import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenClip, VideogenScenePlan } from "@openreel/plugin-sdk";
import { TtsRegistry, type LocalVideogenAdapter } from "../registry/registry.module";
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

/**
 * Cinematic live-action engine.
 *
 * Unlike the legacy slide composer this adapter never draws a presentation:
 * it asks an image model for a photographic film still (or lets a video model
 * animate it when VIDEO_* is configured), then turns it into a 24 fps shot
 * with camera movement, film grain, vignette and a restrained colour grade.
 * When no image provider is configured it fails loudly instead of silently
 * producing a slide deck.
 */

export const CINEMATIC_NEGATIVE_PROMPT = [
  "cartoon",
  "anime",
  "illustration",
  "painting",
  "3d render",
  "cgi",
  "video game",
  "flat design",
  "powerpoint",
  "slide",
  "presentation",
  "poster",
  "infographic",
  "diagram",
  "title card",
  "text",
  "letters",
  "captions",
  "watermark",
  "logo",
  "ui",
  "low quality",
  "blurry",
  "plastic skin",
  "oversaturated",
].join(", ");

/** Photographic law appended to every scene prompt. Short enough to survive
 * gateway prompt limits, strict enough to keep the deck out of the film. */
export const CINEMATIC_LAW = [
  "Photorealistic cinematic film still from a live-action movie.",
  "Shot on ARRI Alexa 35, 35mm anamorphic lens, cinematic widescreen composition.",
  "Natural motivated lighting, true-to-life skin texture with visible pores and fine hair.",
  "Shallow depth of field, realistic bokeh, subtle 35mm film grain, halation.",
  "Muted teal-and-amber cinematic colour grade, deep shadows, preserved highlights.",
  "Real locations and real props, documentary-level physical detail.",
  "No text, no captions, no titles, no logos, no watermark.",
  "Not a cartoon, anime, illustration, 3D render, CGI, poster, infographic or presentation slide.",
].join(" ");

export function buildCinematicPrompt(
  scene: VideogenScenePlan,
  continuity?: string,
  previousVisualPrompt?: string,
): string {
  const parts = [
    String(scene.visualPrompt ?? "").trim(),
    scene.motionDescription ? `Camera: ${String(scene.motionDescription).trim()}` : "",
    continuity ? `Film continuity: ${continuity.trim()}` : "",
    previousVisualPrompt ? `Match-cut from the previous shot: ${previousVisualPrompt.trim()}` : "",
    CINEMATIC_LAW,
  ].filter(Boolean);
  return parts.join("\n").slice(0, 3_800);
}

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
      y = `(ih-ih/zoom)*on/${frames}`;
      break;
    case "static":
      break;
    default:
      // Slow push with a barely perceptible lateral drift: the "dynamic" shot.
      zoom = `1+0.07*on/${frames}`;
      x = `(iw-iw/zoom)/2+8*sin(on/48)`;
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
      // A blurred copy of the graded frame acts as an anamorphic bloom so the
      // result does not read as a raw generation.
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

interface SceneOptions {
  outDir: string;
  width: number;
  height: number;
  fps: number;
  voiceId?: string;
  continuity?: string;
  previousVisualPrompt?: string;
}

@Injectable()
export class CinematicAdapter implements LocalVideogenAdapter {
  readonly id = "cinematic";
  readonly label = "电影级写实（AI 摄影 + 电影运镜 + 胶片颗粒）";
  private readonly logger = new Logger(CinematicAdapter.name);

  constructor(
    private readonly tts: TtsRegistry,
    private readonly settings: SettingsService,
  ) {}

  async generateScene(scene: VideogenScenePlan, options: SceneOptions): Promise<VideogenClip> {
    fs.mkdirSync(options.outDir, { recursive: true });
    const index = Math.max(0, Math.round(scene.index));
    const imageConfig = readImageGenConfig();
    if (!imageConfig) {
      throw new Error(
        "电影级生成需要配置图像模型：请在 apps/server/.env 设置 IMAGE_BASE_URL / IMAGE_API_KEY " +
        "（OpenAI 兼容 images/generations，或 IMAGE_BASE_URL=https://api.kie.ai + IMAGE_PAYLOAD_STYLE=kie + IMAGE_MODEL=nano-banana-2）。" +
        "未配置时不会退回幻灯片，以免产出 PPT 质感。",
      );
    }

    const audio = await synthesizeDefault(
      this.tts,
      toSpokenNarration(scene.narration) || scene.narration,
      { voiceId: options.voiceId || "mock", emotion: scene.emotion },
      { dir: options.outDir, basename: `scene-${index}-audio` },
    );
    const durationSec = Math.max(audio.durationSec + 0.35, scene.durationSec);

    const prompt = buildCinematicPrompt(scene, options.continuity, options.previousVisualPrompt);
    const still = path.join(options.outDir, `scene-${index}-still.png`);
    await generateImage(imageConfig, {
      prompt,
      width: options.width,
      height: options.height,
      output: still,
      negativePrompt: CINEMATIC_NEGATIVE_PROMPT,
    });

    const videoConfig = readVideoGenConfig();
    const shotPath = path.join(options.outDir, `scene-${index}.mp4`);
    if (videoConfig) {
      try {
        await generateVideoClip(
          videoConfig,
          {
            scene,
            prompt,
            firstFramePath: still,
            width: options.width,
            height: options.height,
            fps: Math.min(30, options.fps),
            durationSec,
          },
          shotPath,
        );
        return {
          sceneIndex: scene.index,
          mediaPath: shotPath,
          kind: "video",
          audioPath: audio.audioPath,
          durationSec,
          subtitle: scene.subtitle ?? scene.narration,
          placeholder: false,
          kind_meta: { engine: "i2v", still },
        };
      } catch (error) {
        this.logger.warn(
          `I2V 失败，改用电影运镜静帧: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
        );
      }
    }

    await this.animateStill(still, shotPath, options, durationSec, scene.motion);
    return {
      sceneIndex: scene.index,
      mediaPath: shotPath,
      kind: "video",
      audioPath: audio.audioPath,
      durationSec,
      subtitle: scene.subtitle ?? scene.narration,
      placeholder: false,
      kind_meta: { engine: "still-camera-move", still },
    };
  }

  private async animateStill(
    still: string,
    output: string,
    options: SceneOptions,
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
  if (!image) return "未配置图像模型（需要 IMAGE_BASE_URL / IMAGE_API_KEY）";
  return `图像模型 ${image.model}（${image.style}）${video ? " + 视频模型 I2V" : " + 静帧电影运镜"}`;
}
