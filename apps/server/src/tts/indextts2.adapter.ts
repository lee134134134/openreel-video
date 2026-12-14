import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import type { PluginContext, TtsAdapter, TtsClipResult, TtsSynthesisOptions, TtsVoice } from "@openreel/plugin-sdk";
import { probeAudioDuration, run } from "../render/ffmpeg.utils";
import { mapPool } from "../common/async-pool";
import type { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { chunkCacheKey, splitTtsChunks } from "./tts-chunking";

export function indexTts2Url(): string {
  return process.env.INDEXTTS2_URL || "http://127.0.0.1:8787";
}

export function indexTts2Available(): boolean {
  if (process.env.INDEXTTS2_URL) return true;
  const candidates = [
    path.resolve(process.cwd(), "services/indextts2"),
    path.resolve(process.cwd(), "../services/indextts2"),
    path.resolve(process.cwd(), "../../services/indextts2"),
    path.resolve(process.cwd(), "../../../services/indextts2"),
  ];
  return candidates.some((dir) => fs.existsSync(path.join(dir, ".ready")));
}

/**
 * indexTTS2 local open-source TTS adapter.
 * Expects a local HTTP service compatible with a simple JSON POST /tts contract:
 * { text, voiceId?, speed?, emotion?, styleDegree?, promptWav? } -> audio/wav.
 * This keeps the integration local-first and low-risk; when service is unavailable,
 * adapter selection falls back to other configured local/cloud adapters.
 *
 * Long scripts (15k+ chars) are synthesized as sentence-aligned chunks: one
 * giant model call is slow, memory-hungry and all-or-nothing. Chunks are
 * content-cached, retried individually (the service answers 429 while busy)
 * and concatenated with a final loudness pass.
 */
function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return Math.min(max, Math.floor(raw));
}

function chunkChars(): number {
  // Larger chunks amortize the per-request reference-audio encoding and keep
  // prosody continuous; smaller ones lower memory and retry cost.
  return envInt("INDEXTTS2_CHUNK_CHARS", 800, 60, 4000);
}

function chunkConcurrency(): number {
  // The bundled service serializes generation behind one lock (429 while
  // busy), so parallel requests only help when it runs multiple workers.
  return envInt("INDEXTTS2_CONCURRENCY", 1, 1, 8);
}

function chunkRetries(): number {
  return envInt("INDEXTTS2_RETRY", 4, 0, 10);
}

function cacheEnabled(): boolean {
  return String(process.env.INDEXTTS2_CACHE ?? "1").toLowerCase() !== "0";
}

function cacheMaxEntries(): number {
  return envInt("INDEXTTS2_CACHE_MAX", 400, 0, 100_000);
}

function cacheMaxBytes(): number {
  // WAV chunks are large (~18 MB per 800 spoken chars); cap by size too.
  return envInt("INDEXTTS2_CACHE_MAX_MB", 1_024, 0, 1_000_000) * 1024 * 1024;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function cacheDir(outDir: string): string {
  return path.join(outDir, ".tts-cache");
}

function cacheFile(outDir: string, key: string): string {
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return path.join(cacheDir(outDir), `${hash}.wav`);
}

/** Keep the content cache bounded by count and total size; oldest first. */
function pruneCache(dir: string, maxEntries: number, maxBytes: number): void {
  if (maxEntries <= 0 || maxBytes <= 0) return;
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".wav"))
      .map((name) => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return { full, at: stat.mtimeMs, size: stat.size };
      })
      .sort((a, b) => b.at - a.at);
    let bytes = 0;
    entries.forEach((entry, index) => {
      bytes += entry.size;
      if (index >= maxEntries || bytes > maxBytes) {
        fs.rmSync(entry.full, { force: true });
      }
    });
  } catch {
    // A cache miss is always safe.
  }
}

function clampStyleDegree(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.55;
  return Math.max(0.5, Math.min(0.6, value));
}

function ttsTimeoutMs(): number {
  const configured = Number(process.env.INDEXTTS2_TIMEOUT_MS);
  // Default 2 hours: CPU generation of a long script must never be cut off.
  return Number.isFinite(configured) && configured > 0 ? configured : 7_200_000;
}

function errorDetail(err: unknown): string {
  const root = err as Error & { cause?: unknown };
  const cause = root?.cause instanceof Error ? root.cause.message : root?.cause;
  return [root?.message, cause].filter(Boolean).join(": ");
}

/**
 * POST JSON and buffer the binary response with node:http(s).
 * `fetch`/undici enforces a fixed 300 s headersTimeout that cannot be raised
 * through AbortSignal, which breaks CPU TTS runs longer than five minutes
 * (`fetch failed` while the service is actually healthy but still generating).
 * node:http has no implicit header timeout, so INDEXTTS2_TIMEOUT_MS is the
 * only limit here.
 */
function postJsonBinary(
  target: string,
  payload: unknown,
  timeoutMs: number,
): Promise<{ status: number; body: Buffer }> {
  const url = new URL(target);
  const client = url.protocol === "https:" ? https : http;
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(data.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
        );
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`indexTTS2 请求超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    timer.unref?.();
    req.on("close", () => clearTimeout(timer));
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(data);
  });
}

interface IndexTts2AdapterOptions {
  /** Machine-wide mutex shared with ComfyUI/FastMetal; omitted in unit tests. */
  gpuLock?: GpuResourceLockService;
}

export class IndexTts2Adapter implements TtsAdapter {
  readonly id = "indextts2";
  readonly label = "indexTTS2 本地配音";

  constructor(private readonly options: IndexTts2AdapterOptions = {}) {}

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    const configured = (process.env.INDEXTTS2_VOICES || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (configured.length > 0) {
      return configured.map((id) => ({ id, label: id }));
    }
    return [{ id: "default", label: "默认音色（口语化自然）" }];
  }

  async synthesize(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    ctx: PluginContext,
  ): Promise<TtsClipResult> {
    const gpuLock = this.options.gpuLock;
    if (!gpuLock) return this.synthesizeInner(text, options, out, ctx);
    // indexTTS2 shares unified memory with ComfyUI/FastMetal: one heavy
    // synthesis at a time, machine-wide (the lease is heartbeated while held).
    const lease = await gpuLock.acquire({
      owner: `openreel-server:${process.pid}`,
      kind: "indextts2",
      priority: 4,
    });
    try {
      return await this.synthesizeInner(text, options, out, ctx);
    } finally {
      lease.release();
    }
  }

  private async synthesizeInner(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    _ctx: PluginContext,
  ): Promise<TtsClipResult> {
    fs.mkdirSync(out.dir, { recursive: true });
    const wavPath = path.join(out.dir, `${out.basename}.wav`);
    const chunks = splitTtsChunks(text, { maxChars: chunkChars() });
    if (!chunks.length) throw new Error("indexTTS2: 文本为空");

    const payload = {
      voiceId: options.voiceId || "default",
      speed: options.speed ?? 0.95,
      // 口语化、松弛自然、轻微日常对话感、语气平实不夸张
      emotion: options.emotion ?? "neutral",
      styleDegree: clampStyleDegree(options.styleDegree),
      // Per-request reference sample wins over the server-wide default.
      promptWav: options.promptWav ?? process.env.INDEXTTS2_PROMPT_WAV,
      style: "口语化、松弛自然、带轻微日常对话感、语气平实不夸张",
    };

    if (cacheEnabled()) pruneCache(cacheDir(out.dir), cacheMaxEntries(), cacheMaxBytes());
    const workDir = fs.mkdtempSync(path.join(out.dir, `.tts-${out.basename}-`));
    try {
      const parts = await mapPool(chunks, chunkConcurrency(), (chunk, index) =>
        synthesizeChunk(chunk, index, payload, workDir, out.dir),
      );
      await concatWavs(parts, wavPath);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }

    const durationSec = await probeAudioDuration(wavPath).catch(() => Math.max(1.5, text.length / 6));
    return { audioPath: wavPath, durationSec, voiceId: options.voiceId || "default", text };
  }
}

/** One chunk request with busy-retry; the local service answers 429 while it
 * is still generating the previous segment. */
async function requestChunk(
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Buffer }> {
  const retries = chunkRetries();
  for (let attempt = 0; ; attempt++) {
    let res: { status: number; body: Buffer };
    try {
      res = await postJsonBinary(`${indexTts2Url()}/tts`, payload, ttsTimeoutMs());
    } catch (err) {
      const detail = errorDetail(err).slice(0, 300);
      if (/超时|timeout/i.test(detail)) {
        throw new Error(
          `indexTTS2 合成超时（${indexTts2Url()}，上限 ${Math.round(ttsTimeoutMs() / 1000)}s）: ${detail}`,
        );
      }
      throw new Error(
        `indexTTS2 服务不可达（${indexTts2Url()}），请先启动本地 indexTTS2 服务: ${detail}`,
      );
    }
    if (res.status === 429 && attempt < retries) {
      await sleep(Math.min(30_000, 1_500 * 2 ** attempt));
      continue;
    }
    return res;
  }
}

async function synthesizeChunk(
  chunk: string,
  index: number,
  payload: Record<string, unknown>,
  workDir: string,
  cacheRoot: string,
): Promise<string> {
  const cachePath = cacheFile(cacheRoot, chunkCacheKey(chunk, payload));
  const wavPath = path.join(workDir, `chunk-${index}.wav`);
  if (cacheEnabled()) {
    try {
      if (fs.existsSync(cachePath)) {
        // Copy out of the cache: pruning may delete it while this job runs.
        fs.copyFileSync(cachePath, wavPath);
        return wavPath;
      }
    } catch {
      // Treat a racing prune as a cache miss.
    }
  }

  const res = await requestChunk({ ...payload, text: chunk });
  if (res.status === 429) {
    throw new Error("indexTTS2 配音服务正忙（上一段仍在生成），请稍后重试或缩短文本");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`indexTTS2 合成失败 (${res.status}): ${res.body.toString("utf8").slice(0, 400)}`);
  }

  const rawPath = path.join(workDir, `chunk-${index}.raw.wav`);
  fs.writeFileSync(rawPath, res.body);
  const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
  const convert = await run(
    ["-y", "-i", rawPath, "-ac", "1", "-ar", "48000", wavPath],
    { command: ffmpegPath, timeoutSec: 60 },
  );
  fs.rmSync(rawPath, { force: true });
  if (convert.code !== 0 || !fs.existsSync(wavPath)) {
    throw new Error(`indexTTS2 语音转码失败: ${convert.stderr.slice(-300)}`);
  }

  if (cacheEnabled()) {
    fs.mkdirSync(cacheDir(cacheRoot), { recursive: true });
    fs.copyFileSync(wavPath, cachePath);
  }
  return wavPath;
}

/** Concatenate chunk WAVs and level the whole clip once, so per-chunk
 * loudness normalization cannot leave audible steps at the joins. */
async function concatWavs(inputs: string[], output: string): Promise<void> {
  if (inputs.length === 1) {
    fs.copyFileSync(inputs[0], output);
    return;
  }
  const listPath = `${output}.concat.txt`;
  fs.writeFileSync(
    listPath,
    inputs.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"),
  );
  const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
  try {
    const res = await run(
      [
        "-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", listPath,
        "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", output,
      ],
      { command: ffmpegPath, timeoutSec: 600 },
    );
    if (res.code !== 0 || !fs.existsSync(output)) {
      throw new Error(`indexTTS2 音频拼接失败: ${res.stderr.slice(-300)}`);
    }
  } finally {
    fs.rmSync(listPath, { force: true });
  }
}
