import { Injectable, Logger, Optional } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { probeAudioDurationUse, run } from "../../render/ffmpeg.utils";
import { GpuResourceLockService } from "../../common/gpu-resource-lock.service";
import {
  ComfyUiClient,
  readComfyUiConfig,
  type ComfyRunResult,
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

export interface ComfyLipSyncInput {
  /** Presenter still/frame that supplies the face. */
  image: string;
  /** Narration audio that drives the mouth. */
  audio: string;
  prompt?: string;
  fps?: number;
  seed?: number;
  output: string;
}

/** Cap the long edge of generated media on slow CPUs. 0/NaN = no cap; aspect ratio is preserved. */
function capSize(width: number, height: number, maxEdge: number): { width: number; height: number } {
  if (!Number.isFinite(maxEdge) || maxEdge <= 0) return { width, height };
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge) return { width, height };
  const scale = maxEdge / longEdge;
  return { width: Math.max(64, Math.round(width * scale)), height: Math.max(64, Math.round(height * scale)) };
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

export type VideoWorkflowFamily = "ltx" | "wan" | "generic";

/** The model family a video graph is built for, inferred from its nodes. */
export function workflowFamily(workflow: Record<string, unknown>): VideoWorkflowFamily {
  const classes = Object.values(workflow).map((node) =>
    String((node as Record<string, unknown> | null)?.class_type ?? ""),
  );
  if (classes.some((type) => /ltx/i.test(type))) return "ltx";
  if (classes.some((type) => /^wan/i.test(type))) return "wan";
  return "generic";
}

/**
 * Frame count a video model accepts:
 * - Wan (and most others) expect 4n+1 frames;
 * - LTX-Video expects 8n+1 frames (LTXVImgToVideo length step is 8).
 * Getting this wrong makes the model reject the graph or return a frozen clip.
 */
export function videoFrameCount(durationSec: number, fps: number, family: VideoWorkflowFamily): number {
  const raw = Math.max(9, Math.round(Math.max(0.5, durationSec) * Math.max(1, fps)));
  const step = family === "ltx" ? 8 : 4;
  return Math.max(9, Math.round((raw - 1) / step) * step + 1);
}

export interface LipSyncWorkflowStatus {
  workflow?: string;
  exists: boolean;
  ready: boolean;
  placeholder: boolean;
  reason?: string;
}

/** Resolve the configured lip-sync workflow file (env override wins). */
export function resolveLipSyncWorkflowFile(config?: Pick<ComfyUiConfig, "workflowDir">): string {
  const explicit = String(process.env.COMFYUI_LIPSYNC_WORKFLOW ?? "").trim();
  if (explicit) return explicit;
  return config?.workflowDir ? path.join(config.workflowDir, "lipsync.json") : "";
}

/**
 * Inspect a lip-sync workflow without touching ComfyUI.
 * Returns an explicit "not configured" status for missing/placeholder graphs
 * (e.g. `TODO_MuseTalk_Or_LipSync_Node`) and, when available, missing nodes,
 * so callers can refuse dispatch instead of failing deep inside a job.
 */
export function inspectLipSyncWorkflow(
  workflowFile: string,
  availableNodes?: ReadonlySet<string>,
): LipSyncWorkflowStatus {
  if (!workflowFile) {
    return {
      exists: false,
      ready: false,
      placeholder: false,
      reason: "口型驱动未配置：未找到 lipsync 工作流路径（设置 COMFYUI_LIPSYNC_WORKFLOW 或使用 comfy-workflows/lipsync.json）",
    };
  }
  if (!fs.existsSync(workflowFile)) {
    return {
      workflow: workflowFile,
      exists: false,
      ready: false,
      placeholder: false,
      reason: `口型驱动工作流不存在：${workflowFile}`,
    };
  }
  let raw = "";
  let parsed: unknown;
  try {
    raw = fs.readFileSync(workflowFile, "utf8");
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      workflow: workflowFile,
      exists: true,
      ready: false,
      placeholder: false,
      reason: `口型驱动工作流不是合法 JSON：${String((error as Error)?.message ?? error).slice(0, 200)}`,
    };
  }
  const nodes = parsed && typeof parsed === "object"
    ? Object.values(parsed as Record<string, unknown>)
        .map((node) => (node && typeof node === "object" ? (node as Record<string, unknown>).class_type : undefined))
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  const placeholderClasses = nodes.filter((nodeClass) => /TODO/i.test(nodeClass));
  const placeholderToken = /TODO_MuseTalk_Or_LipSync_Node|"class_type"\s*:\s*"TODO_/.test(raw);
  if (placeholderClasses.length > 0 || placeholderToken) {
    return {
      workflow: workflowFile,
      exists: true,
      ready: false,
      placeholder: true,
      reason:
        "口型驱动未配置：lipsync.json 仍是占位模板（TODO_MuseTalk_Or_LipSync_Node），" +
        "请安装 MuseTalk 等本地口型引擎并按 lipsync.README.md 替换为真实 ComfyUI API 工作流",
    };
  }
  if (nodes.length === 0) {
    return {
      workflow: workflowFile,
      exists: true,
      ready: false,
      placeholder: false,
      reason: "口型驱动工作流没有有效节点",
    };
  }
  if (availableNodes && availableNodes.size > 0) {
    const missing = [...new Set(nodes)].filter((nodeClass) => !availableNodes.has(nodeClass));
    if (missing.length > 0) {
      return {
        workflow: workflowFile,
        exists: true,
        ready: false,
        placeholder: false,
        reason: `口型驱动工作流缺少 ComfyUI 节点：${missing.join(", ")}（请安装对应节点或替换工作流）`,
      };
    }
  }
  return { workflow: workflowFile, exists: true, ready: true, placeholder: false };
}

@Injectable()
export class ComfyUiService {
  private readonly logger = new Logger(ComfyUiService.name);
  private client?: ComfyUiClient;
  private clientKey = "";
  private healthAt = 0;
  private healthValue = false;

  constructor(@Optional() private readonly gpuLock?: GpuResourceLockService) {}

  config(): ComfyUiConfig | undefined {
    return readComfyUiConfig();
  }

  /** Synchronous lip-sync readiness check (workflow file + placeholder + optional node set). */
  lipSyncStatus(availableNodes?: ReadonlySet<string>): LipSyncWorkflowStatus {
    return inspectLipSyncWorkflow(resolveLipSyncWorkflowFile(this.config()), availableNodes);
  }

  isEnabled(): boolean {
    return Boolean(this.config());
  }

  /**
   * One heavy ComfyUI render at a time across every local accelerator.
   * The lock is shared with FastMetal/indexTTS2 through the file protocol, so
   * a separate MCP process excludes this server too. Optional for unit tests.
   */
  private async runLocked(
    client: ComfyUiClient,
    workflow: Record<string, unknown>,
    output: string,
  ): Promise<ComfyRunResult> {
    if (!this.gpuLock) return client.run(workflow, output);
    const lease = await this.gpuLock.acquire({
      owner: `openreel-server:${process.pid}`,
      kind: "comfyui",
      priority: 3,
    });
    try {
      return await client.run(workflow, output);
    } finally {
      lease.release();
    }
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

  /** Installed node classes and their input schemas (cached by the client). */
  async objectInfo(ttlMs = 60_000): Promise<Record<string, unknown>> {
    const client = this.currentClient();
    if (!client) throw new Error("ComfyUI 未启用（设置 COMFYUI_BASE_URL）");
    return client.objectInfo(ttlMs);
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
    const size = capSize(input.width, input.height, Number(process.env.COMFYUI_IMAGE_MAX_EDGE ?? 0));
    const baseValues = this.values(config, {
      prompt: input.prompt,
      negative: input.negativePrompt ?? "",
      width: size.width,
      height: size.height,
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
        const result = await this.runLocked(client, prepared.workflow, input.output);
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

    if (refs.length && config.img2imgWorkflow) {
      try {
        return await this.generateWithReference(
          client, config.img2imgWorkflow, refs[0], baseValues, input.output, warnings,
        );
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 300);
        this.logger.warn(`ComfyUI 图生图参考失败，回退普通 T2I: ${msg}`);
        warnings.push(`图生图参考失败，已回退普通 T2I（可能丢失参考图风格）：${msg}`);
      }
    }

    const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(config.t2iWorkflow), baseValues));
    const result = await this.runLocked(client, prepared.workflow, input.output);
    const allWarnings = [...warnings, ...prepared.warnings];
    return { path: result.path, engine: "comfyui", ...(allWarnings.length ? { warnings: allWarnings } : {}) };
  }

  /**
   * Reference-guided still via core img2img nodes. Unlike the IPAdapter template
   * this needs no custom node pack, so a user key image still steers the shot on
   * a stock ComfyUI install.
   */
  private async generateWithReference(
    client: ComfyUiClient,
    workflowFile: string,
    reference: string,
    baseValues: Record<string, string | number | undefined>,
    output: string,
    warnings: string[],
  ): Promise<{ path: string; engine: "comfyui"; warnings?: string[] }> {
    const values = { ...baseValues, REF_IMAGE_1: await client.uploadImage(reference) };
    const prepared = await this.prepare(client, fillWorkflow(loadWorkflow(workflowFile), values));
    const result = await this.runLocked(client, prepared.workflow, output);
    const all = [...warnings, ...prepared.warnings];
    return { path: result.path, engine: "comfyui", ...(all.length ? { warnings: all } : {}) };
  }

  async generateVideo(input: ComfyVideoInput): Promise<{ path: string; engine: "comfyui-flf2v" | "comfyui-i2v"; warnings?: string[] }> {
    const client = this.currentClient();
    const config = this.config();
    if (!client || !config) throw new Error("ComfyUI 未启用：请设置 COMFYUI_BASE_URL 或 VIDEOGEN_PROVIDER=comfyui");
    if (!input.firstFrame) throw new Error("本地视频生成需要首帧（角色锚点/分镜图）");
    const candidates = this.videoCandidates(config, Boolean(input.lastFrame));
    if (!candidates.length) {
      throw new Error("未找到 ComfyUI I2V 工作流（或 FLF2V）：请设置 COMFYUI_I2V_WORKFLOW/COMFYUI_FLF2V_WORKFLOW，或把 i2v-*.json / flf2v-*.json 放进工作流目录");
    }

    const first = await client.uploadImage(input.firstFrame);
    const last = input.lastFrame ? await client.uploadImage(input.lastFrame) : undefined;
    const warnings: string[] = [];
    const failures: string[] = [];
    const outDir = path.dirname(input.output);
    const rawBase = path.join(outDir, `${path.basename(input.output, path.extname(input.output))}-comfy`);

    for (const workflowFile of candidates) {
      try {
        const template = loadWorkflow(workflowFile);
        const family = workflowFamily(template);
        const wantsLast = Boolean(last) && JSON.stringify(template).includes("__LAST_FRAME__");
        const values = this.values(config, {
          prompt: input.prompt,
          negative: input.negativePrompt ?? "",
          width: input.width,
          height: input.height,
          fps: input.fps,
          frames: videoFrameCount(input.durationSec, input.fps, family),
          seed: input.seed ?? Math.floor(Math.random() * 2_147_483_647),
          FIRST_FRAME: first,
          LAST_FRAME: wantsLast ? last : undefined,
        }, family);
        const prepared = await this.prepare(client, fillWorkflow(template, values));
        const result = await this.runLocked(client, prepared.workflow, rawBase);
        const video = await this.toMp4(result.files, result.path, input.output, input.fps);
        warnings.push(...prepared.warnings);
        return {
          path: video,
          engine: wantsLast ? "comfyui-flf2v" : "comfyui-i2v",
          ...(warnings.length ? { warnings } : {}),
        };
      } catch (error) {
        const msg = String((error as Error)?.message ?? error).slice(0, 300);
        failures.push(`${path.basename(workflowFile)}: ${msg}`);
        this.logger.warn(`ComfyUI 视频工作流 ${path.basename(workflowFile)} 失败: ${msg}`);
      }
    }
    throw new Error(`所有 ComfyUI 视频工作流均失败：${failures.join("；")}`.slice(0, 1_600));
  }

  /**
   * Audio-driven talking head: the presenter frame + narration audio go
   * through a lip-sync workflow, and the narration is muxed back onto the
   * result so the mouth and the voice are the same performance.
   *
   * The workflow is user-supplied (COMFYUI_LIPSYNC_WORKFLOW or lipsync.json in
   * the workflow dir) because the node pack varies per install; tokens are
   * __IMAGE__ / __AUDIO__ (aliases __SPEAKER_IMAGE__, __DRIVING_AUDIO__).
   */
  async generateLipSync(input: ComfyLipSyncInput): Promise<{ path: string; engine: "comfyui-lipsync"; warnings?: string[] }> {
    const client = this.currentClient();
    const config = this.config();
    if (!client || !config) throw new Error("ComfyUI 未启用：请设置 COMFYUI_BASE_URL 或 VIDEOGEN_PROVIDER=comfyui");
    if (!fs.existsSync(input.image)) throw new Error(`口播参考图不存在: ${input.image}`);
    if (!fs.existsSync(input.audio)) throw new Error(`口播音频不存在: ${input.audio}`);
    const workflowFile = resolveLipSyncWorkflowFile(config);
    const status = inspectLipSyncWorkflow(workflowFile);
    if (!status.ready) {
      throw new Error(
        `${status.reason ?? "未配置口型驱动工作流"}。` +
          `契约见 apps/server/comfy-workflows/lipsync.README.md（需要 __IMAGE__/__AUDIO__ 等 token 的 ComfyUI API 工作流，如 MuseTalk）。`,
      );
    }

    const image = await client.uploadImage(input.image);
    const audio = await client.uploadAudio(input.audio);
    const template = loadWorkflow(workflowFile);
    const comfyInput = (name: string): string => {
      const dir = (this.config() as any)?.baseDir || process['env']['COMFYUI_DIR'] || "";
      return dir ? path.join(dir, "input", name) : name;
    };
    const outDir = path.dirname(input.output);
    fs.mkdirSync(outDir, { recursive: true });
    // MuseTalkRun expects a video path; convert a still image to a tiny mp4.
    let imageVideoPath = input.image;
    const ext = path.extname(input.image).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp", ".bmp"].includes(ext)) {
      const stillMp4 = path.join(outDir, `${path.basename(input.output, path.extname(input.output))}-face.mp4`);
      const ffmpeg = process['env']['FFMPEG_PATH'] || 'ffmpeg';
      const r = await run([
        "-y", "-loop", "1", "-i", input.image,
        "-t", "1", "-r", "25", "-pix_fmt", "yuv420p",
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        stillMp4,
      ], { command: ffmpeg, timeoutSec: 120 });
      if (r.code === 0 && fs.existsSync(stillMp4)) imageVideoPath = stillMp4;
    }
    const prepared = await this.prepare(client, fillWorkflow(template, {
      IMAGE: image,
      SPEAKER_IMAGE: image,
      FIRST_FRAME: image,
      AUDIO: audio,
      DRIVING_AUDIO: audio,
      // Local absolute paths for nodes that take filesystem paths (e.g. MuseTalkRun).
      IMAGE_PATH: imageVideoPath,
      SPEAKER_IMAGE_PATH: imageVideoPath,
      FIRST_FRAME_PATH: imageVideoPath,
      VIDEO_PATH: imageVideoPath,
      SOURCE_IMAGE_PATH: input.image,
      AUDIO_PATH: input.audio,
      DRIVING_AUDIO_PATH: input.audio,
      COMFY_IMAGE_PATH: comfyInput(image),
      COMFY_AUDIO_PATH: comfyInput(audio),
      PROMPT: input.prompt ?? "natural talking head, accurate lip sync, stable camera",
      NEGATIVE: "",
      SEED: input.seed ?? Math.floor(Math.random() * 2_147_483_647),
      FPS: input.fps ?? 24,
      PREFIX: `openreel_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`,
    }));

    const rawBase = path.join(outDir, `${path.basename(input.output, path.extname(input.output))}-comfy`);
    const result = await this.runLocked(client, prepared.workflow, rawBase);
    const rawVideo = path.join(outDir, `${path.basename(input.output, path.extname(input.output))}-raw.mp4`);
    await this.toMp4(result.files, result.path, rawVideo, input.fps ?? 24);
    try {
      const muxed = await this.muxNarration(rawVideo, input.audio, input.output);
      const warnings = [...prepared.warnings];
      return { path: muxed, engine: "comfyui-lipsync", ...(warnings.length ? { warnings } : {}) };
    } finally {
      fs.rmSync(rawVideo, { force: true });
    }
  }

  /**
   * Generic template runner for internal pipelines (Markdown script → storyboard
   * stills) and the MCP bridge: same workflow preparation and GPU mutex as the
   * productized generators, without the video/TTS post-processing.
   */
  async runTemplate(input: {
    workflow?: Record<string, unknown>;
    templateFile?: string;
    values?: Record<string, string | number | undefined>;
    output: string;
  }): Promise<{ path: string; files: string[]; kind: string; warnings: string[] }> {
    const client = this.currentClient();
    if (!client) throw new Error("ComfyUI 未启用：请设置 COMFYUI_BASE_URL 或 VIDEOGEN_PROVIDER=comfyui");
    const template = input.workflow ?? (input.templateFile ? loadWorkflow(input.templateFile) : undefined);
    if (!template) throw new Error("需要 workflow 或 templateFile");
    const prepared = await this.prepare(client, fillWorkflow(template, input.values ?? {}));
    const result = await this.runLocked(client, prepared.workflow, input.output);
    return { path: result.path, files: result.files, kind: result.kind, warnings: prepared.warnings };
  }

  /** Keep the narration as the audio master; the picture may be shorter. */
  private async muxNarration(video: string, audio: string, output: string): Promise<string> {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const ext = path.extname(output) || ".mp4";
    const part = path.join(path.dirname(output), `${path.basename(output, ext)}.part${ext}`);
    const audioDuration = await probeAudioDurationUse(process.env.FFPROBE_PATH || "ffprobe", audio).catch(() => undefined);
    const args = ["-y", "-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k"];
    if (audioDuration && audioDuration > 0) args.push("-t", String(audioDuration));
    else args.push("-shortest");
    args.push("-movflags", "+faststart", part);
    const result = await run(args, { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 });
    if (result.code !== 0 || !fs.existsSync(part)) {
      fs.rmSync(part, { force: true });
      throw new Error(`口播音轨混流失败: ${result.stderr.slice(-300)}`);
    }
    fs.renameSync(part, output);
    return output;
  }

  /**
   * Ordered video workflows to try. Configured templates win; otherwise the
   * LTX templates come before Wan because LTX runs on modest/CPU hardware and
   * Wan needs a much larger GPU. Missing files are skipped.
   */
  private videoCandidates(config: ComfyUiConfig, hasLastFrame: boolean): string[] {
    const defaults = hasLastFrame
      ? ["flf2v-ltx.json", "flf2v-wan.json", "i2v-ltx.json", "i2v-wan.json"]
      : ["i2v-ltx.json", "i2v-wan.json"];
    const configured = hasLastFrame
      ? [config.flf2vWorkflow, config.i2vWorkflow]
      : [config.i2vWorkflow];
    const all = [
      ...configured,
      ...defaults.map((name) => path.join(config.workflowDir, name)),
    ];
    return [...new Set(all.filter((file): file is string => typeof file === "string" && fs.existsSync(file)))];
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
    family: VideoWorkflowFamily = "generic",
  ): Record<string, string | number | undefined> {
    const models = envModels();
    if (family === "ltx") {
      // LTX-Video is a single checkpoint (VAE included) driven by a T5 text
      // encoder. Reusing the SD checkpoint/umT5 defaults here loads the wrong
      // weights and decodes to black frames.
      models.CHECKPOINT = String(process.env.COMFYUI_LTX_CHECKPOINT ?? "").trim() || "ltx-video-2b-v0.9.5.safetensors";
      models.CLIP = String(process.env.COMFYUI_LTX_CLIP ?? "").trim()
        || String(process.env.COMFYUI_CLIP ?? "").trim()
        || "t5xxl_fp16.safetensors";
    }
    const size = capSize(input.width, input.height, Number(process.env.COMFYUI_VIDEO_MAX_EDGE ?? 0));
    // LTX patchifies at 32 px; Wan and SD at 8 px.
    const align = family === "ltx" ? 32 : 8;
    return {
      ...models,
      PROMPT: input.prompt,
      NEGATIVE: input.negative,
      WIDTH: Math.max(64, Math.round(size.width / align) * align),
      HEIGHT: Math.max(64, Math.round(size.height / align) * align),
      SEED: input.seed,
      STEPS: config.steps,
      CFG: config.cfg,
      FPS: input.fps ?? 24,
      FRAMES: input.frames ?? 49,
      DENOISE: Math.max(0.1, Math.min(1, Number(process.env.COMFYUI_IMG2IMG_DENOISE) || 0.62)),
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
    const first = files[0] ?? primary;
    const { seqPattern, startNumber } = (() => {
      const base = path.basename(first);
      // ComfyUI SaveImage: prefix_00001_.png ; also name-0001.png / name_0001.png
      const m = base.match(/^(.*?)(\d+)([^\d]*)(\.[^.]+)$/);
      if (!m) return { seqPattern: base, startNumber: 0 };
      const [, head, num, tail, ext] = m;
      return { seqPattern: `${head}%0${num.length}d${tail}${ext}`, startNumber: parseInt(num, 10) || 0 };
    })();
    const args = isSequence
      ? [
          "-y",
          "-framerate", String(Math.max(1, Math.round(fps))),
          "-start_number", String(startNumber),
          "-i", path.join(path.dirname(first), seqPattern),
          "-c:v", "libx264",
          "-preset", "medium",
          "-crf", "18",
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
          "-crf", "18",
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
