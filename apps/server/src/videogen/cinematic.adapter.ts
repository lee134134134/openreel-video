import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenCharacter, VideogenClip, VideogenPlan, VideogenScenePlan } from "@openreel/plugin-sdk";
import { TtsRegistry } from "../registry/registry.module";
import type {
  AdapterSpec,
  LocalVideogenAdapter,
  PlanPreparation,
  SceneGenerationOptions,
} from "../registry/videogen.adapter-interface";
import { SettingsService } from "../config/settings.module";
import { run } from "../render/ffmpeg.utils";
import { synthesizeDefault } from "../tts/adapter-context";
import { toSpokenNarration } from "../tts/spoken-text";
import {
  generateImage,
  readImageGenConfig,
  type ImageGenConfig,
} from "./image-generation.client";
import {
  generateVideoClip,
  readVideoGenConfig,
  type VideoGenConfig,
} from "./video-generation.client";
import { ComfyUiService } from "./comfyui/service";
import {
  CINEMATIC_LAW,
  CINEMATIC_NEGATIVE_PROMPT,
  buildCinematicPrompt,
} from "./prompting";
import { isLocalOnly } from "./local-mode";

export {
  CINEMATIC_LAW,
  CINEMATIC_NEGATIVE_PROMPT,
  buildCinematicPrompt,
} from "./prompting";
export { isLocalOnly } from "./local-mode";

export interface CinematicStillArgsInput {
  still: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  motion?: VideogenScenePlan["motion"];
}

/** Build the FFmpeg invocation that animates one photoreal still.
 *  Kept pure so tests can assert the film-look chain without a GPU. */
export function buildCinematicStillVideoArgs(input: CinematicStillArgsInput): string[] {
  const width = Math.max(2, Math.round(input.width / 2) * 2);
  const height = Math.max(2, Math.round(input.height / 2) * 2);
  const fps = Math.max(12, Math.round(input.fps));
  const duration = Math.max(0.6, input.durationSec);
  const frames = Math.max(2, Math.round(duration * fps));
  const bilinearWidth = width * 2;
  const bilinearHeight = height * 2;
  const motion = String(input.motion ?? "dynamic").toLowerCase();

  let zoom = "1.0";
  let x = "(iw-iw/zoom)/2";
  let y = "(ih-ih/zoom)/2";
  switch (motion) {
    case "zoom-in":
      zoom = `1+0.10*on/${frames}`;
      break;
    case "zoom-out":
      zoom = `1.10-0.10*on/${frames}`;
      break;
    case "pan-left":
      zoom = "1.06";
      x = `(iw-iw/zoom)*(1-on/${frames})`;
      break;
    case "pan-right":
      zoom = "1.06";
      x = `(iw-iw/zoom)*on/${frames}`;
      break;
    case "pan-up":
      zoom = "1.06";
      y = `(ih-ih/zoom)*(1-on/${frames})`;
      break;
    case "pan-down":
      zoom = "1.06";
      y = `(ih-ih/zoom)*(1-on/${frames})`;
      break;
    case "static":
      break;
    default:
      zoom = `1+0.07*on/${frames}`;
      x = "(iw-iw/zoom)/2+8*sin(on/48)";
      break;
  }

  const fadeOutStart = Math.max(0, duration - 0.35);
  const filters = [
    `scale=${bilinearWidth}:${bilinearHeight}:force_original_aspect_ratio=increase`,
    `crop=${bilinearWidth}:${bilinearHeight}`,
    `zoompan=z='${zoom}':x='${x}':y='${y}':d=1:s=${width}x${height}:fps=${fps}`,
    "eq=contrast=1.06:saturation=0.90:brightness=-0.012:gamma=1.02",
    "noise=alls=6:allf=t",
    "vignette=PI/5",
    "unsharp=5:5:0.35:5:5:0.0",
    "fade=t=in:st=0:d=0.25",
    `fade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.35`,
    "format=yuv420p",
    "setsar=1",
  ].join(",");

  return [
    "-y",
    "-loop", "1",
    "-framerate", String(fps),
    "-t", duration.toFixed(3),
    "-i", input.still,
    "-filter_complex",
    `[0:v]${filters}[graded]` +
      `;[graded]split=2[base][bloom]` +
      `;[bloom]gblur=sigma=14[soft]` +
      `;[base][soft]blend=all_mode=screen:all_opacity=0.10[vout]`,
    "-map", "[vout]",
    "-an",
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "19",
    "-pix_fmt", "yuv420p",
    "-r", String(fps),
    "-movflags", "+faststart",
    input.output,
  ];
}

function anchorPrompt(character: VideogenCharacter, continuity?: string): string {
  return [
    `Character reference portrait of ${character.name}: ${character.appearance}.`,
    "Front-facing three-quarter portrait, neutral studio background, even soft light, full costume visible, photorealistic skin texture, sharp focus, same face from every angle.",
    continuity ? `Film continuity: ${continuity}` : "",
    "No text, no logo, no watermark, no collage, no multiple people.",
  ].filter(Boolean).join("\n").slice(0, 1_200);
}

@Injectable()
export class CinematicAdapter implements LocalVideogenAdapter {
  readonly id = "cinematic";
  readonly label = "电影级写实（AI 摄影 + 电影运镜 + 胶片颗粒）";
  readonly spec: AdapterSpec = {
    id: "cinematic",
    label: "电影级写实",
    type: "video",
    priority: 100,
    tags: ["cinematic", "photoreal", "film", "local"],
  };
  private readonly logger = new Logger(CinematicAdapter.name);

  constructor(
    private readonly tts: TtsRegistry,
    private readonly settings: SettingsService,
    private readonly comfy: ComfyUiService = new ComfyUiService(),
  ) {}

  /** Preflight: lock character identities with reusable anchor portraits. */
  async prepare(
    plan: VideogenPlan,
    options: { outDir: string; width: number; height: number; fps: number },
  ): Promise<PlanPreparation> {
    const characters = plan.characters ?? [];
    if (!characters.length) return {};
    fs.mkdirSync(options.outDir, { recursive: true });
    const characterAnchors: Record<string, string> = {};
    const warnings: string[] = [];
    const useComfy = this.comfy.isEnabled();
    const imageConfig = isLocalOnly() ? undefined : readImageGenConfig();

    for (const character of characters) {
      const file = path.join(options.outDir, `anchor-${character.id}.png`);
      const cached = ["png", "jpg", "jpeg", "webp"]
        .map((ext) => path.join(options.outDir, `anchor-${character.id}.${ext}`))
        .find((candidate) => fs.existsSync(candidate));
      if (cached) {
        characterAnchors[character.id] = cached;
        continue;
      }
      const prompt = character.anchorPrompt || anchorPrompt(character, plan.continuityBible);
      try {
        let saved = file;
        if (useComfy) {
          const generated = await this.comfy.generateImage({
            prompt,
            negativePrompt: CINEMATIC_NEGATIVE_PROMPT,
            width: options.width,
            height: options.height,
            seed: character.seed,
            output: file,
          });
          saved = generated.path;
        } else if (imageConfig) {
          await generateImage(imageConfig, {
            prompt,
            width: options.width,
            height: options.height,
            output: file,
            negativePrompt: CINEMATIC_NEGATIVE_PROMPT,
          });
        } else {
          warnings.push(`角色 ${character.name} 缺少锚点图：无本地 ComfyUI 或图像模型`);
          continue;
        }
        characterAnchors[character.id] = saved;
      } catch (error) {
        warnings.push(
          `角色 ${character.name} 锚点图生成失败: ${String((error as Error)?.message ?? error).slice(0, 160)}`,
        );
      }
    }
    return { characterAnchors, warnings };
  }

  async generateScene(scene: VideogenScenePlan, options: SceneGenerationOptions): Promise<VideogenClip> {
    fs.mkdirSync(options.outDir, { recursive: true });
    const index = Math.max(0, Math.round(scene.index));
    const useComfy = this.comfy.isEnabled();
    const imageConfig = isLocalOnly() ? undefined : readImageGenConfig();
    if (!useComfy && !imageConfig) {
      throw new Error(
        "电影级生成需要本地 ComfyUI（推荐：设置 COMFYUI_BASE_URL=http://127.0.0.1:8188）" +
        "或配置图像模型：请在 apps/server/.env 设置 IMAGE_BASE_URL / IMAGE_API_KEY " +
        "（OpenAI 兼容 images/generations，或 IMAGE_BASE_URL=https://api.kie.ai + IMAGE_PAYLOAD_STYLE=kie）。" +
        "未配置时不会退回幻灯片，以免产出 PPT 质感。",
      );
    }

    const audio = await synthesizeDefault(
      this.tts,
      toSpokenNarration(scene.narration) || scene.narration,
      {
        // Cloud voice ids would fail on local engines; let them pick defaults.
        voiceId: isLocalOnly() ? "" : (options.voiceId || "mock"),
        emotion: scene.emotion,
      },
      { dir: options.outDir, basename: `scene-${index}-audio` },
    );
    const durationSec = Math.max(audio.durationSec + 0.35, scene.durationSec);

    const prompt = buildCinematicPrompt(scene, options.continuity, options.previousVisualPrompt);
    const negative = scene.promptPack?.negative || CINEMATIC_NEGATIVE_PROMPT;
    const seed = scene.promptPack?.seed;

    // Character anchors: every shot reuses the same reference portraits so the
    // face and costume never drift between clips.
    const references = (scene.characters ?? [])
      .map((id) => options.characterAnchors?.[id])
      .filter((file): file is string => typeof file === "string" && fs.existsSync(file));

    let still = path.join(options.outDir, `scene-${index}-still.png`);
    let imageEngine = "cloud";
    if (useComfy) {
      try {
        const generated = await this.comfy.generateImage({
          prompt,
          negativePrompt: negative,
          width: options.width,
          height: options.height,
          seed,
          output: still,
          referenceImages: references,
        });
        still = generated.path;
        imageEngine = "comfyui";
      } catch (error) {
        this.logger.warn(
          `ComfyUI 分镜图失败，改用备用图像服务: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
        );
        if (!imageConfig) throw error;
        await generateImage(imageConfig, {
          prompt,
          width: options.width,
          height: options.height,
          output: still,
          negativePrompt: negative,
        });
      }
    } else {
      await generateImage(imageConfig!, {
        prompt,
        width: options.width,
        height: options.height,
        output: still,
        negativePrompt: negative,
      });
    }

    const shotPath = path.join(options.outDir, `scene-${index}.mp4`);
    const videoPrompt = String(scene.promptPack?.video ?? "").trim()
      || [scene.visualPrompt, scene.motionDescription].filter(Boolean).join("。");
    const chained = options.chainedFirstFrame && fs.existsSync(options.chainedFirstFrame)
      ? options.chainedFirstFrame
      : undefined;
    const firstFrame = chained ?? still;

    if (useComfy) {
      try {
        const result = await this.comfy.generateVideo({
          prompt: videoPrompt,
          negativePrompt: negative,
          firstFrame,
          // Only shots that open on the previous shot's last frame use FLF2V:
          // the model morphs the previous ending into this shot's keyframe.
          // The opening shot has no predecessor, so it animates via I2V.
          lastFrame: chained ? still : undefined,
          width: options.width,
          height: options.height,
          fps: Math.min(30, options.fps),
          durationSec,
          seed,
          output: shotPath,
        });
        return this.clip(scene, shotPath, audio.audioPath, durationSec, {
          engine: result.engine,
          still,
          imageEngine,
          chainFrom: firstFrame !== still ? firstFrame : undefined,
        });
      } catch (error) {
        this.logger.warn(
          `ComfyUI 视频失败，改用电影运镜静帧: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
        );
      }
    }

    const videoConfig = isLocalOnly() ? undefined : readVideoGenConfig();
    if (videoConfig) {
      try {
        await generateVideoClip(
          videoConfig,
          {
            scene,
            prompt: videoPrompt,
            firstFramePath: still,
            width: options.width,
            height: options.height,
            fps: Math.min(30, options.fps),
            durationSec,
          },
          shotPath,
        );
        return this.clip(scene, shotPath, audio.audioPath, durationSec, {
          engine: "i2v", still, imageEngine,
        });
      } catch (error) {
        this.logger.warn(
          `I2V 失败，改用电影运镜静帧: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
        );
      }
    }

    await this.animateStill(still, shotPath, options, durationSec, scene.motion);
    return this.clip(scene, shotPath, audio.audioPath, durationSec, {
      engine: "still-camera-move", still, imageEngine,
    });
  }

  private clip(
    scene: VideogenScenePlan,
    mediaPath: string,
    audioPath: string | undefined,
    durationSec: number,
    meta: Record<string, unknown>,
  ): VideogenClip {
    return {
      sceneIndex: scene.index,
      mediaPath,
      kind: "video",
      audioPath,
      durationSec,
      subtitle: scene.subtitle ?? scene.narration,
      placeholder: false,
      kind_meta: meta,
    };
  }

  private async animateStill(
    still: string,
    output: string,
    options: SceneGenerationOptions,
    durationSec: number,
    motion: VideogenScenePlan["motion"],
  ): Promise<void> {
    const result = await run(
      buildCinematicStillVideoArgs({
        still,
        output,
        width: options.width,
        height: options.height,
        fps: Math.min(24, options.fps > 0 ? options.fps : 24),
        durationSec,
        motion,
      }),
      {
        command: this.settings.settings.ffmpegPath,
        timeoutSec: Math.max(120, Math.round(durationSec * 20)),
      },
    );
    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`电影运镜渲染失败 (code ${result.code}): ${result.stderr.slice(-800)}`);
    }
  }
}

/** Exposed for diagnostics / health copy. */
export function cinematicProviderSummary(
  image: ImageGenConfig | undefined,
  video: VideoGenConfig | undefined,
): string {
  if (!image) return "未配置图像模型（需要 COMFYUI_BASE_URL 或 IMAGE_BASE_URL / IMAGE_API_KEY）";
  return `图像模型 ${image.model}（${image.style}）${video ? " + 视频模型 I2V" : " + 静帧电影运镜"}`;
}
