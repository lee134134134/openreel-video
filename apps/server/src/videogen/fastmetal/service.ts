import { Injectable, Logger, Optional } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { GpuResourceLockService } from "../../common/gpu-resource-lock.service";
import { isLocalOnly } from "../local-mode";

/**
 * FastMetal-5B-QAD adapter (Apple Silicon / MLX).
 *
 * Talks to the local `fastmetal-console` HTTP wrapper (default port 8766):
 *   POST /api/generate  { prompt, width, height, seed, fast } -> { ok, msg: out_path }
 *   GET  /api/status    -> { running, done, video_ready, out_path, model_ready, log }
 *   GET  /api/video?f=<file>
 *   POST /api/stop
 *
 * The upstream script currently exposes text-to-video only (no first-frame
 * conditioning), so ComfyUI keeps I2V/FLF2V continuity and keyframe duties.
 * All calls run under the machine-wide `~/.openreel/gpu-lock` lease.
 */
export interface FastmetalConfig {
  baseUrl: string;
  /** Use the console's `--fast` path (fewer denoise steps + RIFE interpolation). */
  fast: boolean;
  timeoutMs: number;
  pollIntervalMs: number;
  /** Longest side of the generated video; 1280 matches the 1280x704 720P preset. */
  maxEdge: number;
}

export interface FastmetalVideoInput {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  output: string;
}

interface FastmetalStatus {
  running?: boolean;
  video_ready?: boolean;
  done?: boolean;
  out_path?: string | null;
  model_ready?: boolean;
  log?: string;
}

interface FastmetalGenerateResponse {
  ok?: boolean;
  msg?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

function falsy(value: string | undefined): boolean {
  return /^(0|false|no|off)$/i.test(String(value ?? "").trim());
}

export function readFastmetalConfig(
  env: Record<string, string | undefined> = process.env,
): FastmetalConfig | undefined {
  if (falsy(env.FASTMETAL_ENABLED)) return undefined;
  const rawUrl = String(env.FASTMETAL_BASE_URL ?? "").trim();
  const baseUrl = (rawUrl || "http://127.0.0.1:8766").replace(/\/+$/, "");
  const fastRaw = String(env.FASTMETAL_FAST ?? "").trim();
  const fast = fastRaw === "" ? true : truthy(fastRaw);
  return {
    baseUrl,
    fast,
    timeoutMs: clamp(Number(env.FASTMETAL_TIMEOUT_MS) || 900_000, 10_000, 3_600_000),
    pollIntervalMs: clamp(Number(env.FASTMETAL_POLL_INTERVAL_MS) || 1_500, 100, 30_000),
    maxEdge: clamp(Number(env.FASTMETAL_MAX_EDGE) || 1280, 256, 1280),
  };
}

/**
 * Snap to a multiple of 32 (the documented console presets are 448x832,
 * 832x448, 704x1280, 1280x704). Floors so 1280x720 becomes 1280x704 instead
 * of exceeding the 720P memory envelope.
 */
export function normalizeFastmetalSize(
  width: number,
  height: number,
  maxEdge = 1280,
): { width: number; height: number } {
  const w = Math.max(1, Number.isFinite(width) ? width : 832);
  const h = Math.max(1, Number.isFinite(height) ? height : 448);
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const snap = (value: number): number => Math.max(32, Math.floor(value / 32) * 32);
  return { width: snap(w * scale), height: snap(h * scale) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new Error(`FastMetal 返回非 JSON（${res.status}）: ${text.slice(0, 200)}`);
  }
}

function assertLocalInLocalOnly(baseUrl: string): void {
  if (!isLocalOnly()) return;
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    host = "";
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return;
  throw new Error(`LOCAL_ONLY=1 禁止访问远程 FastMetal 地址: ${baseUrl}`);
}

@Injectable()
export class FastmetalService {
  private readonly logger = new Logger(FastmetalService.name);

  constructor(@Optional() private readonly gpuLock?: GpuResourceLockService) {}

  config(): FastmetalConfig | undefined {
    return readFastmetalConfig();
  }

  isEnabled(): boolean {
    return Boolean(this.config());
  }

  async isAvailable(timeoutMs = 2_000): Promise<boolean> {
    const config = this.config();
    if (!config) return false;
    try {
      const res = await fetch(`${config.baseUrl}/api/status`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async generateVideo(input: FastmetalVideoInput): Promise<{ path: string; engine: "fastmetal-t2v" }> {
    const config = this.config();
    if (!config) throw new Error("FastMetal 已禁用（FASTMETAL_ENABLED=0）");
    assertLocalInLocalOnly(config.baseUrl);
    if (this.gpuLock) {
      return this.gpuLock.withLock(
        { owner: `openreel-server:${process.pid}`, kind: "fastmetal", priority: 2 },
        () => this.generateLocked(config, input),
      );
    }
    return this.generateLocked(config, input);
  }

  private async generateLocked(
    config: FastmetalConfig,
    input: FastmetalVideoInput,
  ): Promise<{ path: string; engine: "fastmetal-t2v" }> {
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new Error("FastMetal 提示词不能为空");
    const size = normalizeFastmetalSize(input.width, input.height, config.maxEdge);
    const seed = Number.isFinite(input.seed)
      ? Math.max(1, Math.trunc(Number(input.seed)))
      : Math.floor(Math.random() * 2_147_483_647);
    const base = config.baseUrl;

    const createRes = await fetch(`${base}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, width: size.width, height: size.height, seed, fast: config.fast }),
      signal: AbortSignal.timeout(Math.min(30_000, config.timeoutMs)),
    });
    if (!createRes.ok) {
      throw new Error(`FastMetal 生成接口 ${createRes.status}: ${(await createRes.text()).slice(0, 200)}`);
    }
    const created = (await parseJson(createRes)) as FastmetalGenerateResponse;
    if (created.ok !== true) {
      throw new Error(`FastMetal 拒绝生成: ${String(created.msg ?? "未知错误").slice(0, 300)}`);
    }
    const expectedOut = String(created.msg ?? "").trim();

    const deadline = Date.now() + config.timeoutMs;
    let notRunningPolls = 0;
    let outFile = "";
    for (;;) {
      if (Date.now() > deadline) {
        await this.stop(base);
        throw new Error(`FastMetal 生成超时（${Math.round(config.timeoutMs / 1000)}s）`);
      }
      await sleep(config.pollIntervalMs);
      const statusRes = await fetch(`${base}/api/status`, {
        signal: AbortSignal.timeout(Math.min(10_000, config.timeoutMs)),
      });
      if (!statusRes.ok) throw new Error(`FastMetal 状态查询失败: ${statusRes.status}`);
      const status = (await parseJson(statusRes)) as FastmetalStatus;
      if (status.model_ready === false) {
        throw new Error("FastMetal 模型权重不完整，请检查模型目录下 mlx_dit/vae/text_encoder 文件");
      }
      const statusOut = String(status.out_path ?? "").trim();
      const sameOutput = !expectedOut || !statusOut || statusOut === expectedOut;
      if (status.done === true && sameOutput) {
        outFile = statusOut || expectedOut;
        break;
      }
      if (status.running === true) {
        notRunningPolls = 0;
      } else {
        notRunningPolls += 1;
        if (notRunningPolls >= 2) {
          const logTail = String(status.log ?? "").trim().slice(-300);
          throw new Error(`FastMetal 生成进程结束但没有产出视频${logTail ? `: ${logTail}` : ""}`);
        }
      }
    }

    const filename = outFile.split(/[\\/]/).pop() ?? "";
    if (!filename) throw new Error("FastMetal 完成但未返回输出文件名");
    const downloadRes = await fetch(`${base}/api/video?f=${encodeURIComponent(filename)}`, {
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 300_000)),
    });
    if (!downloadRes.ok) throw new Error(`FastMetal 视频下载失败: ${downloadRes.status}`);
    const bytes = Buffer.from(await downloadRes.arrayBuffer());
    if (!bytes.length) throw new Error("FastMetal 返回空视频文件");

    const target = path.resolve(input.output);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.fastmetal.part`;
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, target);
    this.logger.log(`FastMetal 生成完成: ${target} (${size.width}x${size.height}${config.fast ? ", fast" : ""})`);
    return { path: target, engine: "fastmetal-t2v" };
  }

  private async stop(base: string): Promise<void> {
    try {
      await fetch(`${base}/api/stop`, { method: "POST", signal: AbortSignal.timeout(5_000) });
    } catch {
      /* best effort */
    }
  }
}
