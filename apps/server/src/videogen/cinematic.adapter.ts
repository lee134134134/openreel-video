import { Injectable, Logger, Optional } from "@nestjs/common";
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
import { run, hasVideoStreamUse, defaultDrawtextFont } from "../render/ffmpeg.utils";
import { escapeDrawtext } from "../render/args";
import { synthesizeDefault } from "../tts/adapter-context";
import { prepareSpokenNarration } from "../tts/tts-pronunciation";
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
import { FastmetalService } from "./fastmetal/service";
import { detectDeviceProfile } from "./device-route";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import {
  CINEMATIC_LAW,
  CINEMATIC_NEGATIVE_PROMPT,
  buildCinematicPrompt,
} from "./prompting";
import { isLocalOnly } from "./local-mode";
import { ParallaxMotionService } from "./parallax-motion.service";
import { isBlackMedia, isNearBlack, measureLuma } from "./media-quality";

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
      zoom = `1+0.03*on/${frames}`;
      x = "(iw-iw/zoom)/2+6*sin(on/60)";
      y = "(ih-ih/zoom)/2+4*cos(on/72)";
      break;
    default:
      zoom = `1+0.12*on/${frames}`;
      x = "(iw-iw/zoom)/2+18*sin(on/36)";
      y = "(ih-ih/zoom)/2+10*cos(on/48)";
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
    private readonly parallax: ParallaxMotionService = new ParallaxMotionService(settings),
    private readonly fastmetal: FastmetalService = new FastmetalService(),
    @Optional() private readonly llm?: OpencodeClient,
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
        if (await isBlackMedia(this.settings.settings.ffmpegPath, saved)) {
          fs.rmSync(saved, { force: true });
          warnings.push(`角色 ${character.name} 锚点图为黑屏，已丢弃并改用普通分镜`);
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
    const device = detectDeviceProfile();
    const allowComfyVideo = device.videoEngines.includes("comfyui");
    const allowFastmetal = device.videoEngines.includes("fastmetal");
    const imageConfig = isLocalOnly() ? undefined : readImageGenConfig();
    const noImageProvider = !useComfy && !imageConfig;

    const audio = await synthesizeDefault(
      this.tts,
      prepareSpokenNarration(scene.narration) || scene.narration,
      {
        // Cloud voice ids would fail on local engines; let them pick defaults.
        voiceId: isLocalOnly() ? "" : (options.voiceId || "default"),
        emotion: scene.emotion,
      },
      { dir: options.outDir, basename: `scene-${index}-audio` },
    );
    const durationSec = Math.max(audio.durationSec + 0.35, scene.durationSec);

    const prompt = buildCinematicPrompt(scene, options.continuity, options.previousVisualPrompt);
    const negative = scene.promptPack?.negative || CINEMATIC_NEGATIVE_PROMPT;
    const seed = scene.promptPack?.seed;

    // Character anchors: every shot reuses the same reference portraits so the
    // face and costume never drift between clips. A user-supplied shot reference
    // is appended so it can steer style/composition via img2img.
    const references = [
      ...(scene.characters ?? []).map((id) => options.characterAnchors?.[id]),
      scene.shotSpec?.referenceImage,
    ].filter((file, index, all): file is string =>
      typeof file === "string" && fs.existsSync(file) && all.indexOf(file) === index,
    );

    let still = path.join(options.outDir, `scene-${index}-still.png`);
    let imageEngine = "cloud";
    const imageWarnings: string[] = [];
    const videoWarnings: string[] = [];
    const fallbackToLocal = async (reason: string) => {
      await this.generateFallbackStill(still, options.width, options.height, scene);
      imageEngine = "local-fallback";
      imageWarnings.push(reason);
      this.logger.warn(reason);
    };
    // A user-supplied key image wins over generation: it is the shot's
    // keyframe verbatim (and the FLF2V end frame for the next boundary).
    let userKeyframe = this.findUserKeyframe(scene);
    if (userKeyframe && (await isBlackMedia(this.settings.settings.ffmpegPath, userKeyframe))) {
      imageWarnings.push(`用户关键图片接近全黑，已忽略并改用生成画面: ${path.basename(userKeyframe)}`);
      userKeyframe = undefined;
    }
    if (userKeyframe) {
      still = userKeyframe;
      imageEngine = "user-keyframe";
    } else if (noImageProvider) {
      // Zero-dep fallback: render a clean local title card so a 5s "一句话成片" still works
      // without ComfyUI/IMAGE_BASE_URL. We keep the cinematic motion pipeline (zoom/pan) over it.
      await fallbackToLocal("未配置图像模型/ComfyUI，已使用本地文字卡片生成画面（可在设置中配置 IMAGE_BASE_URL 或 ComfyUI 获得 AI 画面）");
    } else if (useComfy) {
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
        if (generated.warnings?.length) imageWarnings.push(...generated.warnings);
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 240);
        this.logger.warn(`ComfyUI 分镜图失败，改用备用图像服务: ${msg}`);
        imageWarnings.push(`ComfyUI 分镜图失败: ${msg}`);
        if (!imageConfig) {
          await fallbackToLocal("无备用图像服务，已使用本地文字卡片兜底");
        } else {
          try {
            await generateImage(imageConfig, {
              prompt,
              width: options.width,
              height: options.height,
              output: still,
              negativePrompt: negative,
            });
            imageEngine = "cloud-fallback";
          } catch (cloudError) {
            const cloudMsg = String((cloudError as Error)?.message ?? cloudError).slice(0, 240);
            await fallbackToLocal(`图像服务不可用（${cloudMsg}），已使用本地文字卡片兜底（可配置 ComfyUI / IMAGE_BASE_URL 获得 AI 画面）`);
          }
        }
      }
    } else {
      try {
        await generateImage(imageConfig!, {
          prompt,
          width: options.width,
          height: options.height,
          output: still,
          negativePrompt: negative,
        });
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 240);
        await fallbackToLocal(`图像服务不可用（${msg}），已使用本地文字卡片兜底（可配置 ComfyUI / IMAGE_BASE_URL 获得 AI 画面）`);
      }
    }

    if (imageEngine !== "local-fallback") {
      await this.assertUsableStill(still, prompt);
    }
    still = await this.normalizeStillResolution(still, options.width, options.height, options.outDir, index, imageWarnings);

    // Gate 2: optional multimodal keyframe audit before spending minutes on I2V/FLF2V.
    // Enabled via VIDEOGEN_KEYFRAME_AUDIT=1 when LLM credentials are configured.
    let keyframeAudit: { score: number; passed: boolean; attempts: number; issues: string[] } | undefined;
    if (
      process.env.VIDEOGEN_KEYFRAME_AUDIT === "1" &&
      this.llm &&
      hasOpencodeCredentials(this.llm) &&
      (imageEngine === "comfyui" || imageEngine === "cloud" || imageEngine === "cloud-fallback")
    ) {
      const maxRetries = Math.max(0, Math.min(2, Math.floor(Number(process.env.VIDEOGEN_KEYFRAME_AUDIT_RETRIES ?? 2))));
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const audit = await this.auditKeyframeStill(still, scene, options.continuity).catch(() => null);
        if (!audit) break;
        keyframeAudit = { score: audit.score, passed: audit.passed, attempts: attempt + 1, issues: audit.issues };
        if (audit.passed) break;
        const msg = `第 ${index + 1} 镜首帧审图未通过（${audit.score}分，第${attempt + 1}次）：${audit.issues.join("；")}`;
        this.logger.warn(msg);
        imageWarnings.push(msg);
        if (attempt >= maxRetries) break;
        const nextSeed = ((seed ?? 1000) + (attempt + 1) * 7919) % 2_147_483_647;
        try {
          if (imageEngine === "comfyui" && useComfy) {
            const regen = await this.comfy.generateImage({
              prompt,
              negativePrompt: negative,
              width: options.width,
              height: options.height,
              seed: nextSeed,
              output: still,
              referenceImages: references,
            });
            still = regen.path;
          } else if (imageConfig) {
            await generateImage(imageConfig, {
              prompt,
              width: options.width,
              height: options.height,
              output: still,
              negativePrompt: negative,
            });
          } else {
            break;
          }
          await this.assertUsableStill(still, prompt);
          still = await this.normalizeStillResolution(still, options.width, options.height, options.outDir, index, imageWarnings);
        } catch (regenError) {
          imageWarnings.push(`首帧重生失败: ${String((regenError as Error)?.message ?? regenError).slice(0, 160)}`);
          break;
        }
      }
    }

    const shotPath = path.join(options.outDir, `scene-${index}.mp4`);
    const videoPrompt = String(scene.promptPack?.video ?? "").trim()
      || [scene.visualPrompt, scene.motionDescription].filter(Boolean).join("。");
    const chained = options.chainedFirstFrame && fs.existsSync(options.chainedFirstFrame)
      ? options.chainedFirstFrame
      : undefined;
    const firstFrame = chained ?? still;

    // Hardware-routed real video. On Apple Silicon >= 30GB (M6 32GB) the new
    // route tries FastMetal-5B-QAD (720P T2V) first, then ComfyUI I2V/FLF2V.
    // On Intel (legacy route) neither local video diffusion engine is called.
    if (allowFastmetal && this.fastmetal.isEnabled()) {
      try {
        const result = await this.fastmetal.generateVideo({
          prompt: videoPrompt,
          width: options.width,
          height: options.height,
          seed,
          output: shotPath,
        });
        if (!(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", shotPath))) {
          throw new Error("FastMetal 返回的视频没有可解码画面");
        }
        return this.clip(scene, shotPath, audio.audioPath, durationSec, {
          engine: result.engine,
          still,
          imageEngine,
          ...(keyframeAudit ? { keyframeAudit } : {}),
          ...(imageWarnings.length ? { imageWarnings } : {}),
          ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
          // Console output is 121 frames @ 24fps (~5.04s); loop under longer narration.
          ...(durationSec > 5.0 ? { loop: true } : {}),
        });
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 240);
        videoWarnings.push(`FastMetal T2V 失败: ${msg}`);
        this.logger.warn(`FastMetal T2V 失败，回退下一个视频引擎: ${msg}`);
      }
    }

    if (useComfy && !allowComfyVideo) {
      videoWarnings.push(`当前设备自动路由为 ${device.route}（${device.label}）：已跳过本地 ComfyUI 视频扩散，使用静帧/2.5D/补帧`);
    }

    if (useComfy && allowComfyVideo) {
      try {
        // On CPU/slow GPUs a full narration-length clip can take hours. Cap the
        // generated motion and loop it under the narration instead.
        const capSec = Math.max(0, Number(process.env.COMFYUI_VIDEO_MAX_SEC) || 0);
        const generationSec = capSec > 0 ? Math.min(durationSec, capSec) : durationSec;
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
          durationSec: generationSec,
          seed,
          output: shotPath,
        });
        if (!(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", shotPath))) {
          throw new Error("ComfyUI 返回的视频没有可解码画面");
        }
        if (result.warnings?.length) videoWarnings.push(...result.warnings);
        return this.clip(scene, shotPath, audio.audioPath, durationSec, {
          engine: result.engine,
          still,
          imageEngine,
          ...(keyframeAudit ? { keyframeAudit } : {}),
          ...(imageWarnings.length ? { imageWarnings } : {}),
          ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
          chainFrom: firstFrame !== still ? firstFrame : undefined,
          // FLF2V was conditioned to end on this exact still: reuse it as the
          // next shot's first frame so segment boundaries match pixel-for-pixel.
          ...(result.engine === "comfyui-flf2v" ? { lastFrame: still } : {}),
          ...(generationSec < durationSec - 0.05 ? { loop: true } : {}),
        });
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 240);
        videoWarnings.push(`ComfyUI 视频失败: ${msg}`);
        this.logger.warn(`ComfyUI 视频失败，改用电影运镜静帧: ${msg}`);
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
            firstFramePath: firstFrame,
            width: options.width,
            height: options.height,
            fps: Math.min(30, options.fps),
            durationSec,
          },
          shotPath,
        );
        if (!(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", shotPath))) {
          throw new Error("视频接口返回的文件没有可解码画面");
        }
        return this.clip(scene, shotPath, audio.audioPath, durationSec, {
          engine: "i2v", still, imageEngine,
          ...(imageWarnings.length ? { imageWarnings } : {}),
          ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
        });
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 240);
        videoWarnings.push(`I2V 接口失败: ${msg}`);
        this.logger.warn(`I2V 失败，改用电影运镜静帧: ${msg}`);
      }
    }

    // Local 2.5D parallax: real depth/layer motion (not a frozen still).
    try {
      if (await this.parallax.available()) {
        await this.parallax.animate({
          input: still,
          output: shotPath,
          width: options.width,
          height: options.height,
          fps: Math.min(30, options.fps > 0 ? options.fps : 24),
          durationSec,
          motion: scene.motion ?? "dynamic",
        });
        if (await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", shotPath)) {
          return this.clip(scene, shotPath, audio.audioPath, durationSec, {
            engine: "frame-sequence", still, imageEngine, ...(keyframeAudit ? { keyframeAudit } : {}), ...(imageWarnings.length ? { imageWarnings } : {}),
            ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
          });
        }
      }
    } catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 240);
      videoWarnings.push(`2.5D 视差失败: ${msg}`);
      this.logger.warn(`2.5D 视差失败，改用连贯帧序列: ${msg}`);
    }

    try {
      await this.animateWithFrameSequence({
        still,
        output: shotPath,
        options,
        durationSec,
        scene,
        prompt,
        negative,
        seed,
        useComfy,
        imageConfig,
      });
      return this.clip(scene, shotPath, audio.audioPath, durationSec, {
        engine: "frame-sequence", still, imageEngine, ...(keyframeAudit ? { keyframeAudit } : {}), ...(imageWarnings.length ? { imageWarnings } : {}),
        ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
      });
    } catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 240);
      videoWarnings.push(`连贯帧序列失败: ${msg}`);
      this.logger.warn(`连贯帧序列失败，改用电影运镜静帧: ${msg}`);
    }
    await this.animateStill(still, shotPath, options, durationSec, scene.motion);
    return this.clip(scene, shotPath, audio.audioPath, durationSec, {
      engine: "still-camera-move", still, imageEngine, ...(keyframeAudit ? { keyframeAudit } : {}), ...(imageWarnings.length ? { imageWarnings } : {}),
      ...(videoWarnings.length ? { warnings: videoWarnings } : {}),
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
      kind_meta: { deviceRoute: detectDeviceProfile().route, ...meta },
    };
  }

  /**
   * Ensure the still matches the target render resolution. Cloud image providers
   * often return small images (e.g. 1024x576); upscaling them later during video
   * rendering makes the final clip blurry. Normalize here with high-quality
   * lanczos scaling + gentle sharpening. Only warn when the upscale is
   * significant (>1.25x): providers commonly return 1792x1024 for 1080p, which
   * is a harmless rounding to the target size.
   */
  private async normalizeStillResolution(
    still: string,
    targetWidth: number,
    targetHeight: number,
    outDir: string,
    index: number,
    warnings?: string[],
  ): Promise<string> {
    const w = Math.max(2, Math.round(targetWidth / 2) * 2);
    const h = Math.max(2, Math.round(targetHeight / 2) * 2);
    const probe = await run([
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-of", "csv=p=0:s=x",
      still,
    ], { command: this.settings.settings.ffprobePath || "ffprobe", timeoutSec: 15 });
    const m = probe.stdout.trim().match(/(\d+)x(\d+)/);
    const srcW = m ? Number(m[1]) : 0;
    const srcH = m ? Number(m[2]) : 0;
    if (srcW === w && srcH === h) return still;
    // How much we have to stretch; src >= target on both axes means no upscale.
    const factor = srcW > 0 && srcH > 0 ? Math.max(w / srcW, h / srcH) : 1;
    const needsUpscale = factor > 1.05;
    const out = path.join(outDir, `scene-${index}-still-${w}x${h}.png`);
    const vf = [
      `scale=${w}:${h}:flags=lanczos:force_original_aspect_ratio=increase`,
      `crop=${w}:${h}`,
      ...(needsUpscale ? ["unsharp=5:5:0.35:5:5:0.0"] : []),
      "format=rgb24",
    ].join(",");
    const result = await run([
      "-y", "-i", still,
      "-vf", vf,
      "-frames:v", "1",
      "-c:v", "png",
      out,
    ], { command: this.settings.settings.ffmpegPath, timeoutSec: 60 });
    if (result.code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) {
      if (factor > 1.25) {
        const msg = `关键帧分辨率偏低 (${srcW}x${srcH})，已放大到 ${w}x${h}（可能影响清晰度；建议使用本地 ComfyUI 生成，或为云端图像服务配置更大的 IMAGE_SIZE）`;
        this.logger.warn(`${msg}: ${path.basename(still)}`);
        warnings?.push(msg);
      }
      return out;
    }
    this.logger.warn(`关键帧分辨率归一化失败，继续使用原图: ${result.stderr.slice(-300)}`);
    return still;
  }

  /**
   * Zero-dependency fallback still: a clean dark card with the scene text.
   * Used when no image model/ComfyUI is configured so we still produce a real video.
   */
  private async generateFallbackStill(output: string, width: number, height: number, scene: VideogenScenePlan): Promise<void> {
    const w = Math.max(2, Math.round(width / 2) * 2);
    const h = Math.max(2, Math.round(height / 2) * 2);
    const text = String(scene.subtitle ?? scene.narration ?? scene.visualPrompt ?? "视频").trim().slice(0, 120);
    const fontFile = defaultDrawtextFont();
    const lines = this.wrapText(text, 18).slice(0, 4);
    const draw = lines.map((line, i) => {
      const yExpr = `(h/2-${((lines.length - 1) * 56) / 2}+${i * 56})`;
      return `drawtext=${fontFile ? `fontfile='${escapeDrawtext(fontFile)}':` : ""}text='${escapeDrawtext(line)}':fontsize=${Math.max(28, Math.round(w * 0.038))}:fontcolor=white:x=(w-text_w)/2:y=${yExpr}:shadowcolor=black@0.55:shadowx=2:shadowy=2`;
    });
    // subtle gradient-like background using color + vignette
    const filters = [
      `color=c=#0f172a:s=${w}x${h}:d=1`,
      "format=rgba",
      "vignette=PI/4",
      ...draw,
      "format=rgb24",
    ].join(",");
    const args = ["-y", "-f", "lavfi", "-i", filters, "-frames:v", "1", "-c:v", "png", output];
    const result = await run(args, { command: this.settings.settings.ffmpegPath, timeoutSec: 30 });
    if (result.code !== 0 || !fs.existsSync(output)) {
      // ultimate fallback: plain color frame
      await run(["-y", "-f", "lavfi", "-i", `color=c=#111827:s=${w}x${h}:d=1`, "-frames:v", "1", output], { command: this.settings.settings.ffmpegPath, timeoutSec: 15 });
    }
  }

  private wrapText(text: string, maxChars: number): string[] {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return ["OpenReel"];
    const out: string[] = [];
    let rest = clean;
    while (rest.length > maxChars) {
      out.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    if (rest) out.push(rest);
    return out;
  }

  /** Gate 2 multimodal still check (matches narration/visualPrompt, rejects garbled text/deformities). */
  private async auditKeyframeStill(
    stillPath: string,
    scene: VideogenScenePlan,
    continuity?: string,
  ): Promise<{ passed: boolean; score: number; issues: string[] } | null> {
    if (!this.llm || !fs.existsSync(stillPath)) return null;
    const base64 = fs.readFileSync(stillPath).toString("base64");
    const minScore = Math.max(40, Math.min(95, Number(process.env.VIDEOGEN_KEYFRAME_AUDIT_MIN_SCORE ?? 65)));
    const result = await this.llm.complete({
      model: process.env.VIDEO_EVAL_VISION_MODEL || "",
      maxTokens: 300,
      temperature: 0,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: [
                "你是分镜首帧审图官。请检查这张关键帧是否适合进入视频生成：",
                `旁白：${String(scene.narration ?? "").slice(0, 200)}`,
                `画面描述：${String(scene.visualPrompt ?? "").slice(0, 260)}`,
                continuity ? `连续性要求：${continuity.slice(0, 200)}` : "",
                "重点排查：1) 主体/场景是否与旁白和画面描述一致；2) 是否有乱码文字/水印/PPT卡片；3) 是否明显手脸畸形或卡通感。",
                "只输出严格 JSON：{score:0..100,passed:boolean,issues:[string]}，不要 Markdown。",
              ].filter(Boolean).join("\n"),
            },
            { type: "image_url", imageUrl: `data:image/png;base64,${base64}` },
          ],
        },
      ],
    });
    const match = /\{[\s\S]*\}/.exec(result.content ?? "");
    if (!match) return null;
    const json = JSON.parse(match[0]) as Record<string, unknown>;
    const score = Math.max(0, Math.min(100, Math.round(Number(json.score) || 0)));
    const issues = Array.isArray(json.issues) ? json.issues.map((v) => String(v).trim()).filter(Boolean).slice(0, 4) : [];
    const passed = typeof json.passed === "boolean" ? json.passed && score >= minScore : score >= minScore;
    return { passed, score, issues };
  }

  /**
   * Fail fast on black/empty/broken stills so we don't render a "black screen" video.
   * Uses ffmpeg signalstats luma: pure black always fails, and a dark frame only
   * fails when it has no highlights at all (moody night shots still pass).
   */
  private async assertUsableStill(still: string, prompt: string): Promise<void> {
    if (!fs.existsSync(still) || fs.statSync(still).size === 0) {
      throw new Error(`关键帧图片为空: ${still}`);
    }
    const luma = await measureLuma(this.settings.settings.ffmpegPath, still);
    if (isNearBlack(luma)) {
      const stats = luma ? `YAVG=${luma.avg.toFixed(2)}, YMAX=${luma.max.toFixed(2)}` : "无法读取亮度";
      throw new Error(`生成的关键帧画面接近全黑（${stats}），已中止避免输出黑屏视频。请检查图像模型/ComfyUI配置与提示词：${prompt.slice(0, 120)}`);
    }
  }

  /**
   * First existing user keyframe image to use verbatim as the shot's starting
   * frame. Identity/style references (`referenceRole: "character" | "style"`)
   * and `shotSpec.referenceImage` MUST go through `references` (IPAdapter /
   * img2img) instead, otherwise outfit/scene generation is bypassed.
   */
  private findUserKeyframe(scene: VideogenScenePlan): string | undefined {
    const role = scene.shotSpec?.referenceRole;
    if (role === "character" || role === "style") {
      const explicitAsset = String(scene.mediaAssetRef ?? "").trim();
      if (explicitAsset && /\.(png|jpe?g|webp)$/i.test(explicitAsset) && fs.existsSync(explicitAsset)) {
        return explicitAsset;
      }
      return undefined;
    }
    const candidates = [scene.mediaAssetRef, scene.referenceImage];
    for (const value of candidates) {
      const file = String(value ?? "").trim();
      if (!file || !/\.(png|jpe?g|webp)$/i.test(file)) continue;
      if (fs.existsSync(file)) return file;
    }
    return undefined;
  }

  private async animateWithFrameSequence(input: {
    still: string;
    output: string;
    options: SceneGenerationOptions;
    durationSec: number;
    scene: VideogenScenePlan;
    prompt: string;
    negative: string;
    seed?: number;
    useComfy: boolean;
    imageConfig: ReturnType<typeof readImageGenConfig>;
  }): Promise<void> {
    const { still, output, options, durationSec, scene, prompt, negative, seed, useComfy } = input;
    const fps = Math.min(24, options.fps > 0 ? options.fps : 24);
    // One keyframe per second (minimum 4), then interpolate to 24fps coherent output.
    const keyframeCount = Math.max(4, Math.round(durationSec) + 1);
    const dir = path.join(path.dirname(output), `frames-${scene.index}`);
    fs.mkdirSync(dir, { recursive: true });
    // The first still may be mislabeled (JPEG bytes in a .png file). The concat
    // demuxer assumes every entry uses the first file's codec, so re-encode
    // frame 0 as a real PNG before mixing it with locally derived PNG frames.
    const firstKeyframe = path.join(dir, "kf-00.png");
    const normalized = await run(
      ["-y", "-i", still, "-frames:v", "1", "-c:v", "png", firstKeyframe],
      { command: this.settings.settings.ffmpegPath, timeoutSec: 60 },
    );
    if (normalized.code !== 0 || !fs.existsSync(firstKeyframe)) {
      throw new Error(`关键帧基准图转换失败 (code ${normalized.code})`);
    }
    const keyframes: string[] = [firstKeyframe];

    for (let i = 1; i < keyframeCount; i++) {
      const p = i / (keyframeCount - 1);
      const framePath = path.join(dir, `kf-${String(i).padStart(2, "0")}.png`);
      let generated = false;

      // Prefer real AI image generation (ComfyUI with reference) for true coherence.
      if (useComfy) {
        const motionHint = p < 0.34 ? "opening motion, subtle change from first frame" : p < 0.67 ? "mid action, natural continuation of movement" : "closing moment, completing the action";
        const framePrompt = `${prompt}\nCoherent cinematic sequence frame ${i + 1}/${keyframeCount}. ${motionHint}. Keep same subject, same environment, same lighting, same camera perspective, continuous motion from previous frame.`;
        try {
          const out = await this.comfy.generateImage({
            prompt: framePrompt,
            negativePrompt: negative,
            width: options.width,
            height: options.height,
            seed: typeof seed === "number" ? seed + i : undefined,
            output: framePath,
            referenceImages: [still, keyframes[keyframes.length - 1]].filter(Boolean),
          });
          if (await isBlackMedia(this.settings.settings.ffmpegPath, out.path)) {
            this.logger.warn(`关键帧 ${i + 1}/${keyframeCount} AI 输出为黑屏，改用本地连贯派生`);
            fs.rmSync(out.path, { force: true });
          } else {
            keyframes.push(out.path);
            generated = true;
          }
        } catch (error) {
          this.logger.warn(`关键帧 ${i + 1}/${keyframeCount} AI生成失败，改用本地连贯派生: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
        }
      }

      // Local coherent derivation from keyframe: each frame is a real image derived
      // from the keyframe with progressive motion (pan/zoom/drift), so 24fps output
      // is continuous rather than a frozen still.
      if (!generated) {
        const w = Math.max(2, Math.round(options.width / 2) * 2);
        const h = Math.max(2, Math.round(options.height / 2) * 2);
        const motion = String(scene.motion ?? "dynamic").toLowerCase();
        let zoom = 1 + 0.12 * p;
        let dx = (p - 0.5) * 36;
        let dy = Math.sin(p * Math.PI) * 18;
        switch (motion) {
          case "zoom-in":
            zoom = 1 + 0.16 * p; dx = 0; dy = 0; break;
          case "zoom-out":
            zoom = 1.16 - 0.16 * p; dx = 0; dy = 0; break;
          case "pan-left":
            zoom = 1.08; dx = 28 - 56 * p; dy = 0; break;
          case "pan-right":
            zoom = 1.08; dx = -28 + 56 * p; dy = 0; break;
          case "pan-up":
            zoom = 1.08; dy = 20 - 40 * p; dx = 0; break;
          case "pan-down":
            zoom = 1.08; dy = -20 + 40 * p; dx = 0; break;
          case "static":
            zoom = 1 + 0.03 * p; dx = Math.sin(p * Math.PI * 2) * 6; dy = Math.cos(p * Math.PI * 2) * 4; break;
          default:
            // dynamic: stronger push-in + drift so motion reads clearly.
            zoom = 1 + 0.16 * p; dx = (p - 0.5) * 42; dy = Math.sin(p * Math.PI) * 22; break;
        }
        const vf = [
          `scale=${Math.round(w * 1.2)}:${Math.round(h * 1.2)}:force_original_aspect_ratio=increase`,
          `crop=${Math.round(w * 1.2)}:${Math.round(h * 1.2)}`,
          `scale=iw*${zoom.toFixed(4)}:ih*${zoom.toFixed(4)}`,
          `crop=${w}:${h}:(iw-ow)/2+${dx.toFixed(2)}:(ih-oh)/2+${dy.toFixed(2)}`,
          `eq=brightness=${(-0.01 * p).toFixed(4)}:saturation=${(1 - 0.03 * p).toFixed(4)}`,
          "format=rgb24",
        ].join(",");
        const r = await run([
          "-y", "-i", still, "-vf", vf, "-frames:v", "1", "-c:v", "png", framePath,
        ], { command: this.settings.settings.ffmpegPath, timeoutSec: 60 });
        if (r.code === 0 && fs.existsSync(framePath)) {
          keyframes.push(framePath);
        }
      }
    }

    if (keyframes.length < 2) {
      // Last resort: derive at least one frame so we can interpolate.
      const end = path.join(dir, "kf-end.png");
      const w = Math.max(2, Math.round(options.width / 2) * 2);
      const h = Math.max(2, Math.round(options.height / 2) * 2);
      await run(["-y", "-i", still, "-vf", `scale=${w}:${h},zoompan=z='1.08':x='(iw-iw/zoom)/2+12':y='(ih-ih/zoom)/2+8':d=1:s=${w}x${h},format=rgb24`, "-frames:v", "1", "-c:v", "png", end], { command: this.settings.settings.ffmpegPath, timeoutSec: 60 }).catch(() => undefined);
      if (fs.existsSync(end)) keyframes.push(end);
    }
    if (keyframes.length < 2) throw new Error("insufficient keyframes for sequence");

    // Smooth 24fps output by motion-interpolating between derived keyframes.
    const segDur = durationSec / keyframes.length;
    const concatList = path.join(dir, "frames.txt");
    const concatBody = keyframes
      .map((f, idx) => `file '${f.replace(/'/g, "'\\''")}'\nduration ${idx === keyframes.length - 1 ? Math.max(0.04, segDur) : segDur}`)
      .join("\n") + `\nfile '${keyframes[keyframes.length - 1].replace(/'/g, "'\\''")}'\n`;
    fs.writeFileSync(concatList, concatBody, "utf-8");

    const filter = [
      `fps=${fps}`,
      `scale=${options.width}:${options.height}:flags=lanczos`,
      `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`,
      "format=yuv420p",
    ].join(",");

    const args = [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", concatList,
      "-vf", filter,
      "-t", String(durationSec),
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-movflags", "+faststart",
      output,
    ];

    const result = await run(args, {
      command: this.settings.settings.ffmpegPath,
      timeoutSec: Math.max(300, Math.round(durationSec * 60)),
    });

    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0 || !(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", output))) {
      const simple = [
        "-y", "-f", "concat", "-safe", "0", "-i", concatList,
        "-vf", `fps=${fps},scale=${options.width}:${options.height}:flags=lanczos,format=yuv420p`,
        "-t", String(durationSec), "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart", output,
      ];
      const r2 = await run(simple, { command: this.settings.settings.ffmpegPath, timeoutSec: Math.max(180, Math.round(durationSec * 30)) });
      if (r2.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
        throw new Error(`连贯帧序列渲染失败 (code ${r2.code}): ${r2.stderr.slice(-800)}`);
      }
    }
    if (!(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", output))) {
      throw new Error("连贯帧序列输出没有可解码画面（关键帧格式不一致）");
    }

    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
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
    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0 || !(await hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", output))) {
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
