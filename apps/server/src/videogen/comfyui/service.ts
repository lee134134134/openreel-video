import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "../../render/ffmpeg.utils";
import {
  ComfyUiClient,
  readComfyUiConfig,
  type ComfyUiConfig,
} from "./client";
import { fillWorkflow, loadWorkflow } from "./workflows";
import { resolveWorkflowModels, type ComfyObjectInfo, type PreparedWorkflow } from "./models";

export interface ComfyImageInput {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  seed?: number;
  output: string;
  referenceImages?: string[];
}

export interface ComfyVideoInput {
  prompt: string;
  negativePrompt?: string;
  firstFrame?: string;
  lastFrame?: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  seed?: number;
  output: string;
}

function envModels(): Record<string, string> {
  return {
    CHECKPOINT: String(process.env.COMFYUI_CHECKPOINT ?? "").trim() || "sd_xl_base_1.0.safetensors",
    UNET: String(process.env.COMFYUI_UNET ?? "").trim() || "wan2.1_i2v_480p_14B_fp8_e4m3fn.safetensors",
    CLIP: String(process.env.COMFYUI_CLIP ?? "").trim() || "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
    VAE: String(process.env.COMFYUI_VAE ?? "").trim() || "wan_2.1_vae.safetensors",
    FLUX_UNET: String(process.env.COMFYUI_FLUX_UNET ?? "").trim() || "flux1-dev.safetensors",
    FLUX_CLIP1: String(process.env.COMFYUI_FLUX_CLIP1 ?? "").trim() || "t5xxl_fp16.safetensors",
    FLUX_CLIP2: String(process.env.COMFYUI_FLUX_CLIP2 ?? "").trim() || "clip_l.safetensors",
    FLUX_VAE: String(process.env.COMFYUI_FLUX_VAE ?? "").trim() || "ae.safetensors",
  };
}

function frameCount(durationSec: number, fps: number): number {
  const raw = Math.max(9, Math.round(Math.max(0.5, durationSec) * Math.max(1, fps)));
  // Wan-family models expect 4n+1 frames.
  return Math.max(9, Math.round((raw - 1) / 4) * 4 + 1);
}

@Injectable()
export class ComfyUiService {
  private readonly logger = new Logger(ComfyUiService.name);
  private client?: ComfyUiClient;
  private clientKey = "";
  private healthAt = 0;
  private healthValue = false;

  /** Latest config (env can change between tests / dev reloads). */
  config(): ComfyUiConfig | undefined {
    return readComfyUiConfig();
  }

  isEnabled(): boolean {
    return Boolean(this.config());
  }

  private currentClient(): ComfyUiClient | undefined {
    const config = this.config();
    if (!config) return undefined;
    const key = `${config.baseUrl}|${config.workflowDir}`;
    if (!this.client || this.clientKey !== key) {
      this.client = new ComfyUiClient(config);
      this.clientKey = key;
      this.healthAt = 0;
    }
    return this.client;
  }

  async isAvailable(): Promise<boolean> {
    const client = this.currentClient();
    if (!client) return false;
    if (Date.now() - this.healthAt < 10_000) return this.healthValue;
    this.healthValue = await client.health();
    this.healthAt = Date.now();
    return this.healthValue;
  }

  /**
   * Validate a filled workflow against the models this ComfyUI actually has
   * installed: substitute a missing model with an installed one when possible,
   * and fail with an actionable message when a whole category is empty.
   * If `/object_info` is unreachable we submit as-is and let ComfyUI validate.
   */
  private async prepare(
    client: ComfyUiClient,
    workflow: Record<string, unknown>,
  ): Promise<PreparedWorkflow> {
    let info: ComfyObjectInfo;
    try {
      info = await client.objectInfo();
    } catch (error) {
      this.logger.warn(
        `ComfyUI 模型列表不可用，跳过工作流校验: ${String((error as Error)?.message ?? error).slice(0, 200)}`,
      );
      return { workflow, warnings: [] };
    }
    const prepared = resolveWorkflowModels(workflow, info);
    for (const warning of prepared.warnings) this.logger.warn(warning);
    return prepared;
  }

  async generateImage(input: ComfyImageInput): Promise<{ path: string; engine: "comfyui"; warnings?: string[] }> {
    const client = this.currentClient();
    const config = this.config();
    if (!client || !config) throw new Error("ComfyUI 未启用：请设置 COMFYUI_BASE_URL 或 VIDEOGEN_PROVIDER=comfyui");
    const baseValues = this.values(config, {
      prompt: input.prompt,
      negative: input.negativePrompt ?? "",
      width: input.width,
      height: input.height,
      seed: input.seed ?? Math.floor(Math.random() * 2_147_483_647),
    });

    const warnings: string[] = [];
    const refs = (input.referenceImages ?? []).filter((file) => Boolean(file) && fs.existsSync(file)).slice(0, 3);
    if (refs.length && config.refWorkflow) {
      try {
        const values = { ...baseValues };
        for (const [index, file] of refs.entries()) {
          values[`REF_IMAGE_${index + 1}`] = await client.uploadImage(file);
        }
        const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(config.refWorkflow), values));
        const result = await client.run(prepared.workflow, input.output);
        return {
          path: result.path,
          engine: "comfyui",
          ...(prepared.warnings.length ? { warnings: prepared.warnings } : {}),
        };
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 300);
        this.logger.warn(`ComfyUI 角色参考工作流失败，回退普通 T2I: ${msg}`);
        warnings.push(`角色参考图工作流失败，已回退普通 T2I（可能换脸）：${msg}`);
      }
    }

    const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(config.t2iWorkflow), baseValues));
    const result = await client.run(prepared.workflow, input.output);
    const allWarnings = [...warnings, ...prepared.warnings];
    return { path: result.path, engine: "comfyui", ...(allWarnings.length ? { warnings: allWarnings } : {}) };
  }

  async generateVideo(input: ComfyVideoInput): Promise<{ path: string; engine: "comfyui-flf2v" | "comfyui-i2v" }> {
    const client = this.currentClient();
    const config = this.config();
    if (!client || !config) throw new Error("ComfyUI 未启用：请设置 COMFYUI_BASE_URL 或 VIDEOGEN_PROVIDER=comfyui");
    if (!input.firstFrame) throw new Error("本地视频生成需要首帧（角色锚点/分镜图）");
    if (!config.i2vWorkflow && !config.flf2vWorkflow) {
      throw new Error("未找到 ComfyUI I2V 工作流：请设置 COMFYUI_I2V_WORKFLOW 或把 i2v-wan.json 放进工作流目录");
    }

    const first = await client.uploadImage(input.firstFrame);
    const last = input.lastFrame ? await client.uploadImage(input.lastFrame) : undefined;
    const values = this.values(config, {
      prompt: input.prompt,
      negative: input.negativePrompt ?? "",
      width: input.width,
      height: input.height,
      fps: input.fps,
      frames: frameCount(input.durationSec, input.fps),
      seed: input.seed ?? Math.floor(Math.random() * 2_147_483_647),
      FIRST_FRAME: first,
      LAST_FRAME: last,
    });

    let engine: "comfyui-flf2v" | "comfyui-i2v" = "comfyui-i2v";
    let result: Awaited<ReturnType<ComfyUiClient["run"]>> | undefined;
    if (last && config.flf2vWorkflow) {
      try {
        const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(config.flf2vWorkflow), values));
        result = await client.run(prepared.workflow, input.output);
        engine = "comfyui-flf2v";
      } catch (error) {
        this.logger.warn(
          `ComfyUI 首尾帧工作流失败，回退 I2V: ${String((error as Error)?.message ?? error).slice(0, 300)}`,
        );
      }
    }
    if (!result) {
      if (!config.i2vWorkflow) {
        throw new Error("首尾帧工作流失败且未配置 I2V 工作流，无法生成视频");
      }
      const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(config.i2vWorkflow), values));
      result = await client.run(prepared.workflow, input.output);
      engine = "comfyui-i2v";
    }

    const video = await this.toMp4(result.files, result.path, input.output, input.fps);
    return { path: video, engine };
  }

  private values(
    config: ComfyUiConfig,
    input: {
      prompt: string;
      negative: string;
      width: number;
      height: number;
      seed: number;
      fps?: number;
      frames?: number;
      FIRST_FRAME?: string;
      LAST_FRAME?: string;
    },
  ): Record<string, string | number | undefined> {
    return {
      ...envModels(),
      PROMPT: input.prompt,
      NEGATIVE: input.negative,
      WIDTH: Math.max(64, Math.round(input.width / 8) * 8),
      HEIGHT: Math.max(64, Math.round(input.height / 8) * 8),
      SEED: input.seed,
      STEPS: config.steps,
      CFG: config.cfg,
      FPS: input.fps ?? 24,
      FRAMES: input.frames ?? 49,
      PREFIX: `openreel_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`,
      FIRST_FRAME: input.FIRST_FRAME,
      LAST_FRAME: input.LAST_FRAME,
    };
  }

  /** Convert any ComfyUI video/image-sequence output into a uniform H.264 MP4. */
  private async toMp4(files: string[], primary: string, output: string, fps: number): Promise<string> {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const isSequence = files.length > 1 && files.every((file) => /\.(png|jpe?g|webp)$/i.test(file));
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    const args = isSequence
      ? [
          "-y",
          "-framerate", String(Math.max(1, Math.round(fps))),
          "-start_number", "0",
          "-i", path.join(path.dirname(files[0]), `${path.basename(files[0]).replace(/-\d+(?=\.[^.]+$)/, "-%04d")}`),
          "-c:v", "libx264",
          "-preset", "medium",
          "-crf", "20",
          "-pix_fmt", "yuv420p",
          "-r", String(Math.max(1, Math.round(fps))),
          "-movflags", "+faststart",
          output,
        ]
      : [
          "-y",
          "-i", primary,
          "-an",
          "-c:v", "libx264",
          "-preset", "medium",
          "-crf", "20",
          "-pix_fmt", "yuv420p",
          "-r", String(Math.max(1, Math.round(fps))),
          "-movflags", "+faststart",
          output,
        ];
    const result = await run(args, { command: ffmpeg, timeoutSec: 1_800 });
    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`ComfyUI 输出转 MP4 失败 (code ${result.code}): ${result.stderr.slice(-800)}`);
    }
    return output;
  }
}
