import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "../render/ffmpeg.utils";
import { SettingsService } from "../config/settings.module";
import { ComfyUiService } from "./comfyui/service";
import { detectDeviceProfile } from "./device-route";
import { generateVideoClip, readVideoGenConfig } from "./video-generation.client";
import { isLocalOnly } from "./local-mode";
import { ParallaxMotionService } from "./parallax-motion.service";
import { isBlackMedia } from "./media-quality";

export interface AnimateKeyframesInput {
  /** One or more keyframe images in order (first is required). */
  keyframes: string[];
  prompt: string;
  negativePrompt?: string;
  output: string;
  width?: number;
  height?: number;
  fps?: number;
  durationSec?: number;
  seed?: number;
  /** Optional motion hint per segment (defaults to gentle cinematic motion). */
  motion?: string;
}

export interface AnimateKeyframesResult {
  output: string;
  engine: "comfyui-flf2v" | "comfyui-i2v" | "i2v" | "frame-sequence" | "still-camera-move";
  framesUsed: number;
  fps: number;
  durationSec: number;
  warnings: string[];
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function even(value: number): number {
  const n = Math.max(2, Math.round(value));
  return n % 2 === 0 ? n : n + 1;
}

/**
 * Turns existing keyframe images into a real 24fps video.
 *
 * Priority:
 * 1. ComfyUI I2V/FLF2V (local, real motion, best for this project)
 * 2. Configured external I2V endpoint (VIDEO_BASE_URL)
 * 3. Local frame-sequence fallback: derive/interpolate frames then minterpolate to 24fps
 * 4. Final fallback: camera motion on the first frame (never a black frame)
 */
@Injectable()
export class KeyframeAnimationService {
  private readonly logger = new Logger(KeyframeAnimationService.name);

  constructor(
    private readonly comfy: ComfyUiService,
    private readonly settings: SettingsService,
    private readonly parallax: ParallaxMotionService,
  ) {}

  async animate(input: AnimateKeyframesInput): Promise<AnimateKeyframesResult> {
    const keyframes = (input.keyframes ?? []).map((f) => String(f).trim()).filter(Boolean);
    if (keyframes.length === 0) throw new Error("至少需要 1 张关键帧图片");
    for (const frame of keyframes) {
      if (!fs.existsSync(frame)) throw new Error(`关键帧不存在: ${frame}`);
    }

    const first = keyframes[0];
    if (await isBlackMedia(this.settings.settings.ffmpegPath, first)) {
      throw new Error(`关键帧图片接近全黑，无法生成有效视频: ${first}`);
    }
    const last = keyframes.length > 1 ? keyframes[keyframes.length - 1] : undefined;
    const fps = clampInt(input.fps, 24, 8, 60);
    const durationSec = Math.max(0.5, Number(input.durationSec) || Math.max(2, keyframes.length - 1));
    const width = even(clampInt(input.width, 1280, 256, 3840));
    const height = even(clampInt(input.height, 720, 256, 3840));
    const output = path.resolve(input.output);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const warnings: string[] = [];

    // 1) Local ComfyUI I2V/FLF2V (recommended). Hardware auto-detection keeps
    //    this real-video path on Apple Silicon; Intel's legacy route skips the
    //    slow CPU video diffusion and uses local motion instead.
    const device = detectDeviceProfile();
    if (this.comfy.isEnabled() && !device.videoEngines.includes("comfyui")) {
      warnings.push(`当前设备自动路由为 ${device.route}（${device.label}）：跳过 ComfyUI 视频扩散，使用本地动效/补帧`);
    }
    if (this.comfy.isEnabled() && device.videoEngines.includes("comfyui")) {
      try {
        const available = await this.comfy.isAvailable();
        if (!available) throw new Error("ComfyUI 已配置但当前不可访问，请确认 ComfyUI 已启动");
        const result = await this.comfy.generateVideo({
          prompt: input.prompt,
          negativePrompt: input.negativePrompt,
          firstFrame: first,
          lastFrame: last,
          width,
          height,
          fps,
          durationSec,
          seed: input.seed,
          output,
        });
        if (await isBlackMedia(this.settings.settings.ffmpegPath, result.path)) {
          throw new Error("ComfyUI 视频输出为黑屏");
        }
        return { output: result.path, engine: result.engine, framesUsed: keyframes.length, fps, durationSec, warnings };
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 400);
        this.logger.warn(`ComfyUI 关键帧视频生成失败，尝试下一方案: ${msg}`);
        warnings.push(`ComfyUI I2V 失败: ${msg}`);
      }
    }

    // 2) External/local HTTP I2V provider (VIDEO_BASE_URL). Supports generic
    //    Kling/Wan/OpenAI-style APIs and can also point to a local gateway.
    const videoConfig = isLocalOnly() ? undefined : readVideoGenConfig();
    if (videoConfig) {
      try {
        await generateVideoClip(videoConfig, {
          scene: { index: 0, durationSec, narration: "", visualPrompt: input.prompt } as any,
          prompt: input.prompt,
          firstFramePath: first,
          width,
          height,
          fps,
          durationSec,
        }, output);
        return { output, engine: "i2v", framesUsed: 1, fps, durationSec, warnings };
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 400);
        this.logger.warn(`I2V 接口失败，回退本地补帧: ${msg}`);
        warnings.push(`I2V 接口失败: ${msg}`);
      }
    }

    // 3) Local 2.5D parallax (real depth/layer motion, no frozen frames).
    try {
      if (await this.parallax.available()) {
        await this.parallax.animate({ input: first, output, width, height, fps, durationSec, motion: input.motion });
        return { output, engine: "frame-sequence", framesUsed: 1, fps, durationSec, warnings };
      }
    } catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 400);
      this.logger.warn(`2.5D 视差失败，回退补帧: ${msg}`);
      warnings.push(`parallax 失败: ${msg}`);
    }

    // 4) Local frame-sequence fallback: produce 24fps by interpolating between
    //    provided keyframes (or deriving motion frames from a single keyframe).
    try {
      await this.animateByFrameSequence({ keyframes, output, width, height, fps, durationSec, motion: input.motion });
      return { output, engine: "frame-sequence", framesUsed: keyframes.length, fps, durationSec, warnings };
    } catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 400);
      this.logger.warn(`本地补帧失败，回退静帧运镜: ${msg}`);
      warnings.push(`frame-sequence 失败: ${msg}`);
    }

    // 5) Final fallback: camera motion on still.
    await this.animateStill(first, output, width, height, fps, durationSec, input.motion);
    return { output, engine: "still-camera-move", framesUsed: 1, fps, durationSec, warnings };
  }

  /**
   * Build a 24fps video from keyframes.
   * - If multiple keyframes are given: distribute them over the duration and
   *   motion-interpolate between them to 24fps (real intermediate frames).
   * - If one keyframe is given: derive coherent motion frames, then interpolate.
   */
  private async animateByFrameSequence(input: {
    keyframes: string[];
    output: string;
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    motion?: string;
  }): Promise<void> {
    const { output, width, height, fps, durationSec } = input;
    const dir = path.join(path.dirname(output), `.frames-${path.basename(output, path.extname(output))}`);
    fs.mkdirSync(dir, { recursive: true });

    let frames: string[] = input.keyframes.filter((f) => fs.existsSync(f));
    if (frames.length === 0) throw new Error("没有可用关键帧");

    // Single keyframe: derive a small coherent sequence so interpolation has motion.
    if (frames.length === 1) {
      const still = frames[0];
      const derivedCount = Math.max(4, Math.round(durationSec) + 1);
      const derived: string[] = [still];
      for (let i = 1; i < derivedCount; i++) {
        const p = i / (derivedCount - 1);
        const framePath = path.join(dir, `kf-${String(i).padStart(3, "0")}.png`);
        const ok = await this.deriveFrame(still, framePath, width, height, p, input.motion);
        if (ok) derived.push(framePath);
      }
      frames = derived;
    }

    if (frames.length < 2) {
      // duplicate last frame so concat+minterpolate has two anchors
      const dup = path.join(dir, "kf-dup.png");
      fs.copyFileSync(frames[0], dup);
      frames = [frames[0], dup];
    }

    // Distribute frames evenly across the requested duration.
    const segDur = durationSec / Math.max(1, frames.length);
    const concatList = path.join(dir, "frames.txt");
    const concatBody = frames
      .map((f) => `file '${f.replace(/'/g, "'\\''")}'\nduration ${segDur}`)
      .join("\n") + `\nfile '${frames[frames.length - 1].replace(/'/g, "'\\''")}'\n`;
    fs.writeFileSync(concatList, concatBody, "utf-8");

    const filter = [
      `scale=${width}:${height}:flags=lanczos:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
      `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`,
      `fps=${fps}`,
      "format=yuv420p",
    ].join(",");

    const args = [
      "-y",
      "-f", "concat", "-safe", "0", "-i", concatList,
      "-vf", filter,
      "-t", String(durationSec),
      "-an",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-movflags", "+faststart",
      output,
    ];

    const result = await run(args, {
      command: this.settings.settings.ffmpegPath,
      timeoutSec: Math.max(120, Math.ceil(durationSec * 90)),
    });
    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`ffmpeg 帧插值失败 (code ${result.code}): ${result.stderr.slice(-1000)}`);
    }
  }

  /** Derive one coherent frame from a still using a gentle camera move. */
  private async deriveFrame(still: string, out: string, width: number, height: number, p: number, motion?: string): Promise<boolean> {
    const m = String(motion ?? "").toLowerCase();
    // basic motion presets; default is a stronger push-in with visible drift.
    let zoom = 1 + 0.14 * p;
    let dx = (p - 0.5) * 40;
    let dy = Math.sin(p * Math.PI) * 20;
    if (m.includes("pull") || m.includes("out") || m === "zoom-out") { zoom = 1.14 - 0.14 * p; dx = 0; dy = 0; }
    if (m === "zoom-in") { zoom = 1 + 0.16 * p; dx = 0; dy = 0; }
    if (m.includes("left")) { zoom = 1.08; dx = 28 - 56 * p; dy = 0; }
    if (m.includes("right")) { zoom = 1.08; dx = -28 + 56 * p; dy = 0; }
    if (m.includes("up")) { zoom = 1.08; dy = 20 - 40 * p; dx = 0; }
    if (m.includes("down")) { zoom = 1.08; dy = -20 + 40 * p; dx = 0; }
    if (m === "static") { zoom = 1 + 0.03 * p; dx = Math.sin(p * Math.PI * 2) * 6; dy = Math.cos(p * Math.PI * 2) * 4; }
    const vf = [
      `scale=${Math.round(width * 1.2)}:${Math.round(height * 1.2)}:force_original_aspect_ratio=increase`,
      `crop=${Math.round(width * 1.2)}:${Math.round(height * 1.2)}`,
      `scale=iw*${zoom.toFixed(4)}:ih*${zoom.toFixed(4)}`,
      `crop=${width}:${height}:(iw-ow)/2+${dx.toFixed(2)}:(ih-oh)/2+${dy.toFixed(2)}`,
      "format=rgb24",
    ].join(",");
    const r = await run(["-y", "-i", still, "-vf", vf, "-frames:v", "1", out], {
      command: this.settings.settings.ffmpegPath,
      timeoutSec: 60,
    });
    return r.code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0;
  }

  private async animateStill(
    still: string,
    output: string,
    width: number,
    height: number,
    fps: number,
    durationSec: number,
    motion?: string,
  ): Promise<void> {
    const total = Math.max(1, Math.round(durationSec * fps));
    const zoomEnd = 1.08;
    const vf = [
      `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase`,
      `crop=${width * 2}:${height * 2}`,
      `zoompan=z='min(${zoomEnd.toFixed(3)},1+${((zoomEnd - 1) / total).toFixed(6)}*on)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${total}:s=${width}x${height}:fps=${fps}`,
      "format=yuv420p",
    ].join(",");
    const r = await run([
      "-y", "-loop", "1", "-framerate", String(fps), "-t", String(durationSec),
      "-i", still, "-vf", vf, "-an",
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart", output,
    ], { command: this.settings.settings.ffmpegPath, timeoutSec: Math.max(120, Math.ceil(durationSec * 30)) });
    if (r.code !== 0 || !fs.existsSync(output)) {
      throw new Error(`静帧运镜失败 (code ${r.code}): ${r.stderr.slice(-800)}`);
    }
  }
}
