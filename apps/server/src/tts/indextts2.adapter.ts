import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import type { PluginContext, TtsAdapter, TtsClipResult, TtsSynthesisOptions, TtsVoice } from "@openreel/plugin-sdk";
import { run } from "../render/ffmpeg.utils";
import { buildAudioEnhanceFilter, type AudioEnhanceSetting } from "../render/audio-enhance.util";
import type { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { chunkCacheKey, splitTtsChunks } from "./tts-chunking";
import type { TtsChunkCache } from "./tts-chunk-cache";
import type { TtsSegmentLedger, TtsSegmentPlanEntry } from "./tts-segment-ledger";
import { segmentKeyForCacheKey } from "./tts-segment-ledger";
import {
  describeIssues,
  inspectAudio,
  qualityRetries,
  validateMergedAudio,
  validateSegment,
} from "./tts-quality";
import { verifySegmentText, verifySpeakerSimilarity, speakerVerifyEnabled, textMismatchSignature } from "./tts-verify";
import { ensureTerminalPunctuationForSpeech, validateSpokenTextIntegrity } from "./spoken-text";

/**
 * All configured TTS hosts, in preference order.
 *
 * `INDEXTTS2_URL` accepts a comma-separated list, so the same narration job
 * can run against two machines (e.g. a Mac mini and a laptop) without a
 * separate gateway: a host that refuses the connection or answers 5xx is
 * skipped for the next one. `INDEXTTS2_FALLBACK_URL` appends one more host.
 */
export function indexTts2Urls(): string[] {
  const raw = [process.env.INDEXTTS2_URL ?? "", process.env.INDEXTTS2_FALLBACK_URL ?? ""].join(",");
  const urls = raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return urls.length ? urls : ["http://127.0.0.1:8787"];
}

export function indexTts2Url(): string {
  return indexTts2Urls()[0];
}

/**
 * True when at least one configured TTS host is this machine. The GPU lock is
 * a machine-wide mutex on unified memory; a purely remote TTS host must not
 * make the local ComfyUI/MLX wait for a lease it does not use.
 */
export function indexTts2HasLocalEndpoint(): boolean {
  return indexTts2Urls().some((raw) => {
    try {
      const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
      return host === "127.0.0.1" || host === "localhost" || host === "::1";
    } catch {
      return false;
    }
  });
}

/**
 * A host that just refused a connection is skipped briefly, so a sleeping
 * second machine does not add a connect timeout to every following chunk.
 */
const ENDPOINT_DOWN_MS = 30_000;
const endpointDownUntil = new Map<string, number>();

function isEndpointDown(url: string): boolean {
  return (endpointDownUntil.get(url) ?? 0) > Date.now();
}

function markEndpointDown(url: string): void {
  endpointDownUntil.set(url, Date.now() + ENDPOINT_DOWN_MS);
}

function markEndpointUp(url: string): void {
  endpointDownUntil.delete(url);
}

/** Live hosts first, down hosts last (kept as a last resort, never dropped). */
function orderedEndpoints(): string[] {
  const urls = indexTts2Urls();
  return [...urls.filter((url) => !isEndpointDown(url)), ...urls.filter((url) => isEndpointDown(url))];
}

export function indexTts2Available(): boolean {
  if (process.env.INDEXTTS2_URL || process.env.INDEXTTS2_FALLBACK_URL) return true;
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
 * Long scripts (15k+ chars) are synthesized as sentence-aligned chunks. Each
 * chunk is:
 *   1. synthesized,
 *   2. encoded to MP3 (48 kHz mono, the pipeline's working format),
 *   3. machine-checked (decodes, audible, duration fits the text),
 *   4. only then cached in SQLite and used as the base for the next segment.
 * The next segment never starts before the previous one passed the gate.
 * Finally the validated MP3 segments are merged into one MP3 with a single
 * loudness pass, so joins cannot leave audible steps.
 */
function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return Math.min(max, Math.floor(raw));
}

function chunkChars(): number {
  // Smaller chunks reduce prosody drift / truncation risk on long Chinese
  // narration; larger ones keep prosody continuous. 280 is a safe default for
  // IndexTTS2 CPU inference while preserving natural sentence boundaries.
  return envInt("INDEXTTS2_CHUNK_CHARS", 280, 60, 4000);
}

function chunkRetries(): number {
  return envInt("INDEXTTS2_RETRY", 4, 0, 10);
}

/**
 * How long one chunk waits for the single-process service to finish the
 * previous synthesis (HTTP 429). A 280-char chunk can take ~20 minutes on CPU;
 * failing after a few seconds would kill a long script whenever a request was
 * orphaned by a server restart or a refresh during a synchronous synthesis.
 */
function busyWaitMs(): number {
  return envInt("INDEXTTS2_BUSY_WAIT_MS", 30 * 60_000, 0, 6 * 60 * 60_000);
}

function cacheEnabled(): boolean {
  return String(process.env.INDEXTTS2_CACHE ?? "1").toLowerCase() !== "0";
}

function cacheMaxEntries(): number {
  return envInt("INDEXTTS2_CACHE_MAX", 400, 0, 100_000);
}

function cacheMaxBytes(): number {
  return envInt("INDEXTTS2_CACHE_MAX_MB", 1_024, 0, 1_000_000) * 1024 * 1024;
}

/**
 * Per-voice reference wav, e.g.
 * INDEXTTS2_VOICE_MAP="女声1=/samples/voices/女声1.wav,男声2=/samples/voices/男声2.wav".
 * The path is what the TTS service can see (inside Docker that is /samples/...).
 * Priority: request promptWav > this map > INDEXTTS2_PROMPT_WAV.
 */
function voicePromptWav(voiceId: string | undefined): string | undefined {
  if (!voiceId) return undefined;
  for (const entry of (process.env.INDEXTTS2_VOICE_MAP || "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    if (entry.slice(0, eq).trim() !== voiceId) continue;
    const wav = entry.slice(eq + 1).trim();
    if (wav) return wav;
  }
  return undefined;
}

/**
 * Per-voice emotion, e.g. INDEXTTS2_VOICE_EMOTIONS="女声1=gentle,男声1=warm".
 * Falls back to INDEXTTS2_EMOTION when the voice is not listed.
 */
function voiceEmotion(voiceId: string | undefined): string | undefined {
  if (!voiceId) return undefined;
  for (const entry of (process.env.INDEXTTS2_VOICE_EMOTIONS || "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    if (entry.slice(0, eq).trim() !== voiceId) continue;
    const emotion = entry.slice(eq + 1).trim();
    if (emotion) return emotion;
  }
  return undefined;
}

const VOICE_EXTS = [".wav", ".mp3", ".m4a", ".flac", ".ogg"];

function repoServiceDir(name: string): string {
  const candidates = [
    path.resolve(process.cwd(), "../services/indextts2", name),
    path.resolve(process.cwd(), "../../services/indextts2", name),
    path.resolve(__dirname, "../../../services/indextts2", name),
    path.resolve(__dirname, "../../../../services/indextts2", name),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

/** Map container paths (/voices/..., /samples/...) to host paths for status checks. */
function hostPathForReference(ref: string): string | undefined {
  const raw = String(ref ?? "").trim();
  if (!raw) return undefined;
  if (/^(https?:|data:)/i.test(raw)) return undefined;
  if (raw.startsWith("/voices/")) return path.join(repoServiceDir("voices"), raw.slice("/voices/".length));
  if (raw.startsWith("/samples/")) return path.join(repoServiceDir("samples"), raw.slice("/samples/".length));
  if (path.isAbsolute(raw) && fs.existsSync(raw)) return raw;
  for (const base of [process.cwd(), repoServiceDir(""), repoServiceDir("samples")]) {
    const candidate = path.resolve(base, raw);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.isAbsolute(raw) ? raw : undefined;
}

/** Reference-audio binding status for a voice id (shown as 已配置/未配置 in the UI). */
export function voiceReferenceInfo(
  voiceId: string,
  env: Record<string, string | undefined> = process.env,
): { configured: boolean; reference: string; referencePath?: string; emotion?: string } {
  const pick = (csv: string | undefined): string | undefined => {
    for (const entry of String(csv || "").split(",")) {
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      if (entry.slice(0, eq).trim() !== voiceId) continue;
      const value = entry.slice(eq + 1).trim();
      if (value) return value;
    }
    return undefined;
  };
  const emotion = pick(env.INDEXTTS2_VOICE_EMOTIONS);
  const mapped = pick(env.INDEXTTS2_VOICE_MAP);
  if (mapped) {
    const remote = /^(https?:|data:)/i.test(mapped);
    const local = remote ? undefined : hostPathForReference(mapped);
    return {
      configured: remote || Boolean(local && fs.existsSync(local)),
      reference: "voice-map",
      referencePath: local ?? mapped,
      ...(emotion ? { emotion } : {}),
    };
  }
  if (voiceId && voiceId !== "default") {
    const voicesDirRaw = process.env.INDEXTTS2_VOICES_DIR;
    const voicesDir = voicesDirRaw
      ? (voicesDirRaw === "/voices" ? repoServiceDir("voices") : voicesDirRaw)
      : repoServiceDir("voices");
    for (const ext of VOICE_EXTS) {
      const candidate = path.join(voicesDir, `${voiceId}${ext}`);
      if (fs.existsSync(candidate)) {
        return {
          configured: true,
          reference: "voices-dir",
          referencePath: candidate,
          ...(emotion ? { emotion } : {}),
        };
      }
    }
  }
  const explicit = String(env.INDEXTTS2_REF_AUDIO ?? env.INDEXTTS2_PROMPT_WAV ?? "").trim();
  if (explicit) {
    const remote = /^(https?:|data:)/i.test(explicit);
    const local = remote ? undefined : hostPathForReference(explicit);
    return {
      configured: remote || Boolean(local && fs.existsSync(local)),
      reference: "env-reference",
      referencePath: local ?? explicit,
      ...(emotion ? { emotion } : {}),
    };
  }
  const sample = path.join(repoServiceDir("samples"), "reference.wav");
  const configured = fs.existsSync(sample);
  return {
    configured,
    reference: configured ? "samples-reference" : "missing",
    referencePath: sample,
    ...(emotion ? { emotion } : {}),
  };
}

const MP3_BITRATE = "192k";
/** Bump when the encoded segment format or the service-side text/audio
 * processing changes so old cache entries miss. v3: prosody pass (enumeration
 * grouping, mixed-language spacing) + tail-safe mastering in the service.
 * v4: the reference voice is part of the cache identity (a swapped voice file
 * at the same path must not replay segments of the old timbre).
 * v5: explicit language and engine policy is part of the cache identity. */
const CACHE_FORMAT_VERSION = "mp3-48k-mono-192k-trim-v5";
/** Bump when segment-text acceptance rules change (old cached bad audio must not be reused). */
const VERIFY_GATE_VERSION = "local-garble-v1";

function envClamped(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, raw));
}

/**
 * Edge-silence trim applied to every synthesized segment before the quality
 * gate. Head trim removes leading dead air; tail trim is more conservative to
 * avoid cutting natural sentence-final decay/breath (a common "截断/收音发虚" cause).
 *
 * Tuning knobs:
 * - INDEXTTS2_TRIM_SILENCE=0 disables trimming
 * - INDEXTTS2_TRIM_SILENCE_DB (default -50 dB, range -80..-20)
 * - INDEXTTS2_TRIM_SILENCE_KEEP_MS (default 120 ms, range 0..1000)  [head keep]
 * - INDEXTTS2_TRIM_TAIL_KEEP_MS (default 260 ms, range 0..1500)    [tail keep]
 */
export function silenceTrimFilter(): string | undefined {
  if (String(process.env.INDEXTTS2_TRIM_SILENCE ?? "1").toLowerCase() === "0") return undefined;
  const thresholdDb = envClamped("INDEXTTS2_TRIM_SILENCE_DB", -50, -80, -20);
  const headKeepSec = envClamped("INDEXTTS2_TRIM_SILENCE_KEEP_MS", 120, 0, 1000) / 1000;
  const tailKeepSec = envClamped("INDEXTTS2_TRIM_TAIL_KEEP_MS", 260, 0, 1500) / 1000;
  const headPass = [
    "silenceremove=start_periods=1",
    "start_duration=0",
    `start_threshold=${thresholdDb}dB`,
    `start_silence=${headKeepSec.toFixed(3)}`,
    "detection=peak",
  ].join(":");
  const tailPass = [
    "silenceremove=start_periods=1",
    "start_duration=0",
    `start_threshold=${thresholdDb}dB`,
    `start_silence=${tailKeepSec.toFixed(3)}`,
    "detection=peak",
  ].join(":");
  // Trim the head, reverse, trim the (original) tail, reverse back.
  return `${headPass},areverse,${tailPass},areverse`;
}

/**
 * Cache identity: the encoded format, the silence-trim settings and the
 * reference voice. Swapping a voice file at the same path must miss the cache,
 * otherwise a resume replays segments synthesized with the old timbre. When
 * the path is not readable from this process (e.g. a container-side path),
 * `INDEXTTS2_VOICE_REVISION` lets the caller force a new identity by hand.
 *
 * Uses host-path size+mtime+sha1 (when readable) so a same-path voice
 * replacement invalidates stale cached segments (P0-5).
 */
function cacheIdentity(payload?: Record<string, unknown>): string {
  const promptWav = typeof payload?.promptWav === "string" ? payload.promptWav : "";
  let ref = promptWav;
  if (promptWav && !/^(https?|data):/.test(promptWav)) {
    const statTarget = hostPathForReference(promptWav) ?? promptWav;
    try {
      const stat = fs.statSync(statTarget);
      let sha1 = "";
      // Voice refs are small; hash full file when reasonable, else head sample.
      const MAX_FULL_HASH = 64 * 1024 * 1024;
      if (stat.size > 0 && stat.size <= MAX_FULL_HASH) {
        sha1 = createHash("sha1").update(fs.readFileSync(statTarget)).digest("hex").slice(0, 16);
      } else if (stat.size > MAX_FULL_HASH) {
        const fd = fs.openSync(statTarget, "r");
        try {
          const buf = Buffer.alloc(1024 * 1024);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          sha1 = createHash("sha1").update(buf.subarray(0, n)).digest("hex").slice(0, 16);
        } finally {
          fs.closeSync(fd);
        }
      }
      ref = `${promptWav}@${stat.size}:${Math.round(stat.mtimeMs)}${sha1 ? `:${sha1}` : ""}`;
    } catch {
      // Unreadable path: fall back to the path alone (use INDEXTTS2_VOICE_REVISION to bust).
    }
  }
  const revision = process.env.INDEXTTS2_VOICE_REVISION ?? "";
  const lang = typeof payload?.lang === "string" ? payload.lang : "legacy";
  const engine = typeof payload?.engine === "string" ? payload.engine : "legacy";
  // Service-side segment size changes the synthesized audio just like a voice
  // swap; keep it in the identity so cached segments from another config are
  // never replayed. `max_text_tokens_per_segment` defaults to 120 in the model.
  const segmentTokens = String(process.env.INDEXTTS2_SEGMENT_TOKENS ?? "").trim() || "120";
  return `${CACHE_FORMAT_VERSION}|lang=${lang}|engine=${engine}|trim=${silenceTrimFilter() ?? "off"}|seg=${segmentTokens}|gate=${VERIFY_GATE_VERSION}|ref=${ref}|rev=${revision}`;
}

/**
 * Pause inserted between two validated segments, picked from the punctuation
 * the chunker cut at. Every chunk is synthesized as a standalone sentence, so
 * without an explicit gap the merged clip sounds rushed at the joins
 * ("赶字黏连"). A sentence boundary gets a longer breath than a clause split.
 *
 * Tuning:
 * - INDEXTTS2_JOIN_SILENCE=0 disables the pauses
 * - INDEXTTS2_JOIN_SILENCE_SENTENCE_MS (default 360) after 。！？!?…
 * - INDEXTTS2_JOIN_SILENCE_SEMICOLON_MS (default 200) after ；;
 * - INDEXTTS2_JOIN_SILENCE_COMMA_MS (default 100) after ，,：:、
 * - INDEXTTS2_JOIN_SILENCE_HARD_MS (default 140) after a hard split
 * - INDEXTTS2_JOIN_SILENCE_SCALE (default 1) scales all of them at once
 */
export function joinPauseMs(previousChunk: string): number {
  if (String(process.env.INDEXTTS2_JOIN_SILENCE ?? "1").toLowerCase() === "0") return 0;
  const scale = envClamped("INDEXTTS2_JOIN_SILENCE_SCALE", 1, 0, 5);
  if (scale <= 0) return 0;
  // Closing quotes/brackets belong to the sentence, not to the boundary.
  const text = String(previousChunk ?? "").trimEnd().replace(/[」”"')）\]】]+$/g, "");
  const last = text.slice(-1);
  let ms: number;
  if (/[。！？!?…]/.test(last)) ms = envClamped("INDEXTTS2_JOIN_SILENCE_SENTENCE_MS", 360, 0, 3000);
  else if (/[；;]/.test(last)) ms = envClamped("INDEXTTS2_JOIN_SILENCE_SEMICOLON_MS", 200, 0, 3000);
  else if (/[，,：:、]/.test(last)) ms = envClamped("INDEXTTS2_JOIN_SILENCE_COMMA_MS", 100, 0, 3000);
  else ms = envClamped("INDEXTTS2_JOIN_SILENCE_HARD_MS", 140, 0, 3000);
  return Math.round(ms * scale);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The TTS service dropped the connection or became temporarily unavailable. */
class TtsServiceRestartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsServiceRestartError";
  }
}

/** Text ASR/critical-token verification failed after retries; caller may split. */
class TtsTextVerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsTextVerifyError";
  }
}

/** The caller aborted the job (user pressed 中断). Never retried or split. */
export class TtsAbortedError extends Error {
  constructor(message = "配音已中断") {
    super(message);
    this.name = "TtsAbortedError";
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TtsAbortedError();
}

/** Sleep that rejects immediately when the job is aborted. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(new TtsAbortedError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new TtsAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface SynthesisState {
  /** Current per-request text cap; lowered when the service dies on a chunk. */
  maxChars: number;
  done: number;
  total: number;
  onProgress?: (done: number, total: number) => void;
  /** Explicit user retake: do not read/write the shared chunk cache. */
  forceRegenerate?: boolean;
  onEndpoint?: (endpoint: string) => void;
  /** Durable segment ledger + job id; absent for one-off syntheses/tests. */
  ledger?: TtsSegmentLedger;
  jobId?: string;
  /** Segments already registered in the ledger (top-level plan + splits). */
  seen: Set<string>;
  nextPosition: number;
  /** Last TTS endpoint that actually served a chunk (observability). */
  lastEndpoint?: string;
  /** Host-resolved reference voice wav for speaker-similarity checks. */
  referenceHostPath?: string;
  /** First accepted segment audio path; used to detect cross-segment timbre drift. */
  firstSegmentAudioPath?: string;
}

/** One validated MP3 segment on disk plus its measured duration. */
interface SynthesizedPart {
  file: string;
  durationSec: number;
  /** Chunk text; its trailing punctuation picks the pause before the next part. */
  text: string;
}

interface IndexTts2AdapterOptions {
  /** Durable segment cache; omitted in unit tests and standalone use. */
  cache?: TtsChunkCache;
  /** Durable per-segment job ledger; omitted in unit tests and standalone use. */
  ledger?: TtsSegmentLedger;
  /** Machine-wide mutex shared with ComfyUI/FastMetal; omitted in tests. */
  gpuLock?: GpuResourceLockService;
}

function clampStyleDegree(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.55;
  // The service maps this to the model's emo_alpha (0..1 after EMO_GAIN), so
  // the adapter allows the full useful range; the API clamps to 0.3..0.9.
  return Math.max(0, Math.min(1, value));
}

/**
 * Default speaking rate when the caller does not pass one.
 *
 * IndexTTS on CPU tends to speak a little fast for Chinese narration, so the
 * default is slightly slower than real time. `INDEXTTS2_SPEED` overrides it
 * (0.8 = noticeably slower, 1.0 = model default, >1 = faster). Keep the range
 * conservative: extreme values hurt prosody and make generation longer.
 */
function defaultSpeed(): number {
  const raw = Number(process.env.INDEXTTS2_SPEED);
  if (!Number.isFinite(raw) || raw <= 0) return 0.86;
  return Math.max(0.5, Math.min(1.5, raw));
}

function ttsTimeoutMs(): number {
  const configured = Number(process.env.INDEXTTS2_TIMEOUT_MS);
  // Default 2 hours: CPU generation of a long script must never be cut off.
  return Number.isFinite(configured) && configured > 0 ? configured : 7_200_000;
}

/**
 * TCP connect timeout for one host. It only guards reaching the machine: the
 * request itself may legitimately run for hours while the GPU synthesizes, so
 * the socket timer is cleared as soon as the connection is established.
 * Without this, a sleeping second machine would stall every chunk until
 * INDEXTTS2_TIMEOUT_MS (2 h) instead of failing over to the live one.
 */
function connectTimeoutMs(): number {
  const configured = Number(process.env.INDEXTTS2_CONNECT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 8_000;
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
  signal?: AbortSignal,
  connectMs = connectTimeoutMs(),
): Promise<{ status: number; body: Buffer }> {
  const url = new URL(target);
  const client = url.protocol === "https:" ? https : http;
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TtsAbortedError());
      return;
    }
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
    // Only time the TCP/TLS handshake; once connected the service may spend
    // the whole ttsTimeoutMs synthesizing before it writes the body.
    let connectTimer: NodeJS.Timeout | undefined;
    const clearConnectTimer = (): void => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = undefined;
    };
    req.on("socket", (socket) => {
      if (!socket.connecting) return;
      connectTimer = setTimeout(() => {
        req.destroy(new Error(`indexTTS2 连接超时（${Math.round(connectMs / 1000)}s，${url.host}）`));
      }, connectMs);
      connectTimer.unref?.();
      socket.once("connect", clearConnectTimer);
      socket.once("secureConnect", clearConnectTimer);
    });
    const onAbort = (): void => {
      req.destroy(new TtsAbortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => {
      clearTimeout(timer);
      clearConnectTimer();
      signal?.removeEventListener("abort", onAbort);
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      clearConnectTimer();
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.aborted ? new TtsAbortedError() : err);
    });
    req.end(data);
  });
}

/** MP3 magic check for a cache hit (ID3 tag or MPEG frame sync). */
function looksLikeMp3(buffer: Buffer): boolean {
  return (
    buffer.length > 2 &&
    ((buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0))
  );
}

export class IndexTts2Adapter implements TtsAdapter {
  readonly id = "indextts2";
  readonly label = "indexTTS2 本地配音";

  constructor(private readonly options: IndexTts2AdapterOptions = {}) {}

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    const withMeta = (id: string, label = id): TtsVoice => {
      const info = voiceReferenceInfo(id);
      return {
        id,
        label,
        meta: {
          configured: info.configured,
          reference: info.reference,
          referencePath: info.referencePath,
          emotion: info.emotion,
          emotionPresets: ["warm", "calm", "gentle", "serious", "friendly"],
        },
      };
    };
    const configured = (process.env.INDEXTTS2_VOICES || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (configured.length > 0) {
      return configured.map((id) => withMeta(id));
    }
    // No explicit list: the voice map keys are the available voices, so
    // configuring three reference wavs is enough to expose all three.
    const mapped = (process.env.INDEXTTS2_VOICE_MAP || "")
      .split(",")
      .map((entry) => entry.slice(0, Math.max(0, entry.indexOf("="))).trim())
      .filter(Boolean);
    if (mapped.length > 0) {
      return mapped.map((id) => withMeta(id));
    }
    return [withMeta("default", "默认音色（口语化自然）")];
  }

  async synthesize(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    ctx: PluginContext,
  ): Promise<TtsClipResult> {
    const gpuLock = this.options.gpuLock;
    // A purely remote TTS host does not compete for this machine's unified
    // memory, so locking here would only stall local ComfyUI/MLX for nothing.
    if (!gpuLock || !indexTts2HasLocalEndpoint()) return this.synthesizeInner(text, options, out, ctx);
    // indexTTS2 shares unified memory with ComfyUI/FastMetal: one heavy
    // synthesis at a time, machine-wide (the lease is heartbeated while held).
    const lease = await gpuLock.acquire({
      owner: `openreel-server:${process.pid}`,
      kind: "indextts2",
      priority: 4,
    });
    try {
      if (options.signal?.aborted) throw new TtsAbortedError();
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
    const signal = options.signal;
    throwIfAborted(signal);
    fs.mkdirSync(out.dir, { recursive: true });
    const integrityIssues = validateSpokenTextIntegrity(text);
    if (integrityIssues.length > 0) {
      console.warn(`[indextts2] text integrity warnings: ${integrityIssues.map((i) => `${i.code}:${i.message}`).join(" | ")} :: ${String(text).slice(-40)}`);
    }
    const normalizedText = ensureTerminalPunctuationForSpeech(String(text ?? "").trim());
    const chunks = splitTtsChunks(normalizedText, { maxChars: chunkChars() });
    if (!chunks.length) throw new Error("indexTTS2: 文本为空");

    const payload = {
      // Article narration is Mandarin-only and must never silently use macOS
      // say as a fallback. These fields are part of the chunk cache key.
      lang: "ZH",
      engine: "index",
      voiceId: options.voiceId || "default",
      speed: options.speed ?? defaultSpeed(),
      // 口语化、松弛自然、轻微日常对话感、语气平实不夸张
      emotion: options.emotion ?? voiceEmotion(options.voiceId) ?? process.env.INDEXTTS2_EMOTION ?? "warm",
      styleDegree: clampStyleDegree(options.styleDegree),
      // Per-request reference sample wins over the voice map, which wins over
      // the server-wide default. The emotion reference is separate: identity
      // comes from promptWav, prosody from emotionPromptWav.
      promptWav: options.promptWav ?? voicePromptWav(options.voiceId) ?? process.env.INDEXTTS2_PROMPT_WAV,
      emotionPromptWav: options.emotionPromptWav ?? process.env.INDEXTTS2_EMOTION_PROMPT_WAV,
      // Service-side tuning is part of the output identity: including it makes
      // the segment cache miss whenever a prosody/emotion knob changes.
      tuning: {
        temperature: process.env.INDEXTTS2_TEMPERATURE,
        topP: process.env.INDEXTTS2_TOP_P,
        topK: process.env.INDEXTTS2_TOP_K,
        emoGain: process.env.INDEXTTS2_EMO_GAIN,
        emoSparsity: process.env.INDEXTTS2_EMO_SPARSITY,
        emoAlpha: process.env.INDEXTTS2_EMO_ALPHA,
      },
      style: "口语化、松弛自然、带轻微日常对话感、语气平实不夸张",
    };

    const cache = this.options.cache;
    const ledger = this.options.ledger;
    const jobId = options.jobId;
    const forceRegenerate = options.forceRegenerate === true;
    if (cache && cacheEnabled() && !forceRegenerate) {
      await cache.prune(cacheMaxEntries(), cacheMaxBytes());
    }
    const workDir = fs.mkdtempSync(path.join(out.dir, `.tts-${out.basename}-`));
    try {
      const seen = new Set<string>();
      if (ledger && jobId) {
        const plan: TtsSegmentPlanEntry[] = chunks.map((chunk, index) => {
          const key = segmentKeyForCacheKey(
            chunkCacheKey(ensureChunkTerminalPunctuation(chunk), payload, cacheIdentity(payload)),
          );
          seen.add(key);
          return { key, position: index, textChars: chunk.length };
        });
        await ledger.begin(jobId, plan);
      }
      const refWav = typeof payload.promptWav === "string" ? payload.promptWav : "";
      const referenceHostPath = refWav ? hostPathForReference(refWav) : undefined;
      const state: SynthesisState = {
        maxChars: chunkChars(),
        done: 0,
        total: chunks.length,
        onProgress: options.onProgress,
        forceRegenerate,
        onEndpoint: (options as any).onEndpoint,
        ledger,
        jobId,
        seen,
        nextPosition: chunks.length,
        ...(referenceHostPath && fs.existsSync(referenceHostPath) ? { referenceHostPath } : {}),
      };
      const parts: SynthesizedPart[] = [];
      for (const chunk of chunks) {
        // Sequential on purpose: the next segment starts only after this one
        // was machine-checked (and cached when it passed). An abort stops
        // here, so finished segments stay cached for the next resume.
        throwIfAborted(signal);
        parts.push(...(await synthesizeAdaptive(chunk, payload, workDir, state, cache, signal)));
      }

      throwIfAborted(signal);
      const mp3Path = path.join(out.dir, `${out.basename}.mp3`);
      const merged = await concatValidated(parts, mp3Path, options.audioEnhance);

      let audioPath = mp3Path;
      if (options.format === "wav") {
        // Explicit WAV request (e.g. a DAW hand-off): the pipeline itself
        // still produced and merged MP3 segments. Convert to a .part file and
        // only publish the WAV after a successful encode.
        const wavPath = path.join(out.dir, `${out.basename}.wav`);
        const wavPart = partPath(wavPath);
        try {
          const convert = await run(
            ["-y", "-hide_banner", "-i", mp3Path, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", wavPart],
            { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 },
          );
          if (convert.code !== 0 || !fs.existsSync(wavPart)) {
            throw new Error(`indexTTS2 合并音频转 WAV 失败: ${convert.stderr.slice(-300)}`);
          }
          fs.renameSync(wavPart, wavPath);
        } finally {
          fs.rmSync(wavPart, { force: true });
        }
        fs.rmSync(mp3Path, { force: true });
        audioPath = wavPath;
      }

      return {
        audioPath,
        durationSec: merged.inspection.durationSec,
        voiceId: options.voiceId || "default",
        text,
      };
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/** One chunk request across every configured host.
 *
 * The first host that answers 2xx wins. A host that refuses the connection,
 * hangs on connect, times out, or answers 5xx is tried against the next one;
 * a 429 (still generating the previous segment) also moves on, then backs off
 * and retries when every host is busy. Only when no host is reachable at all
 * does the adapter wait for a service to come back; a recovered interruption
 * is surfaced as `TtsServiceRestartError` so the caller can shrink the chunk. */
async function requestChunk(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; body: Buffer; endpoint?: string }> {
  const retries = chunkRetries();
  const busyDeadline = Date.now() + busyWaitMs();
  let lastResponse: { status: number; body: Buffer; endpoint?: string } | undefined;
  let lastError = "";
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const urls = orderedEndpoints();
    let unreachable = 0;
    let busy = 0;
    lastResponse = undefined;
    for (const url of urls) {
      throwIfAborted(signal);
      let res: { status: number; body: Buffer };
      try {
        res = await postJsonBinary(`${url}/tts`, payload, ttsTimeoutMs(), signal);
      } catch (err) {
        if (signal?.aborted || err instanceof TtsAbortedError) throw new TtsAbortedError();
        lastError = `${url}: ${errorDetail(err).slice(0, 300)}`;
        markEndpointDown(url);
        unreachable += 1;
        continue;
      }
      markEndpointUp(url);
      if (res.status === 429) {
        // The single-process service is still generating an earlier segment
        // (possibly orphaned by a server restart). Keep waiting: a CPU chunk
        // can take tens of minutes, and the job must not die in seconds.
        busy += 1;
        lastResponse = { ...res, endpoint: url };
        continue;
      }
      if (res.status >= 500) {
        lastResponse = { ...res, endpoint: url };
        continue;
      }
      return { ...res, endpoint: url };
    }
    if (unreachable === urls.length) {
      const healthy = await waitForService(120_000, signal);
      if (!healthy) {
        throw new Error(
          `indexTTS2 服务不可达（${urls.join("、")}），请检查本地 indexTTS2 服务: ${lastError}`,
        );
      }
      // A service restarted under us: let the caller retry a smaller chunk.
      throw new TtsServiceRestartError(`indexTTS2 服务在合成期间中断后恢复: ${lastError}`);
    }
    if (busy === urls.length && Date.now() < busyDeadline) {
      // Every host is busy: poll with a capped backoff (2s → 30s) until the
      // in-flight segment finishes or the busy budget runs out.
      await sleepAbortable(Math.min(30_000, 2_000 * 2 ** Math.min(attempt, 4)), signal);
      continue;
    }
    if (attempt >= retries) {
      if (lastResponse) return lastResponse;
      throw new Error(`indexTTS2 服务不可达（${urls.join("、")}）: ${lastError}`);
    }
    await sleepAbortable(Math.min(30_000, 1_500 * 2 ** attempt), signal);
  }
}

/** Wait until any configured TTS host answers /health again (container restart). */
async function waitForService(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    for (const url of indexTts2Urls()) {
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) });
        if (res.ok) {
          markEndpointUp(url);
          return true;
        }
      } catch {
        // This host is still restarting.
      }
    }
    await sleepAbortable(2_000, signal);
  }
  return false;
}

/**
 * Synthesize one chunk, shrinking it when the local service disconnects or a
 * validation failure indicates that smaller pieces may recover safely.
 */
async function synthesizeAdaptive(
  chunk: string,
  payload: Record<string, unknown>,
  workDir: string,
  state: SynthesisState,
  cache: TtsChunkCache | undefined,
  signal?: AbortSignal,
): Promise<SynthesizedPart[]> {
  throwIfAborted(signal);
  if (chunk.length > state.maxChars) {
    const pieces = splitTtsChunks(chunk, { maxChars: state.maxChars, minChars: 0 });
    if (pieces.length > 1) {
      await supersedeAdaptiveParent(chunk, payload, state, "父分段已拆分为更小分段继续处理");
      // This chunk was already counted once in total; its pieces replace it.
      // Without this the next progress report would show done > total.
      state.total += pieces.length - 1;
      const out: SynthesizedPart[] = [];
      for (const piece of pieces) {
        out.push(...(await synthesizeAdaptive(piece, payload, workDir, state, cache, signal)));
      }
      return out;
    }
  }
  try {
    const part = await synthesizeChunk(chunk, payload, workDir, state, cache, signal);
    state.done += 1;
    state.onProgress?.(state.done, state.total);
    return [part];
  } catch (err) {
    if (err instanceof TtsAbortedError || signal?.aborted) throw new TtsAbortedError();
    const msg = String((err as Error)?.message ?? err);
    const verifyMismatch = /text-mismatch|local-garble|missing-number|transcript-too-short|transcript-too-long|speaker-mismatch|speaker-drift/.test(msg);
    const retryable = err instanceof TtsServiceRestartError || verifyMismatch;
    if (!retryable || chunk.length <= 40) throw err;
    const next = Math.max(40, Math.floor(chunk.length / 2));
    state.maxChars = Math.min(state.maxChars, next);
    const pieces = splitTtsChunks(chunk, { maxChars: next, minChars: 0 });
    if (pieces.length < 2) throw err;
    console.warn(`[tts] split chunk after ${err instanceof TtsServiceRestartError ? "service-restart" : "verify-failure"} (${chunk.length} chars -> ${pieces.length} pieces): ${msg.slice(0, 180)}`);
    await supersedeAdaptiveParent(
      chunk,
      payload,
      state,
      "父分段合成或校验未通过，已拆分为更小分段继续处理",
    );
    state.total += pieces.length - 1;
    const out: SynthesizedPart[] = [];
    for (const piece of pieces) {
      out.push(...(await synthesizeAdaptive(piece, payload, workDir, state, cache, signal)));
    }
    return out;
  }
}

async function supersedeAdaptiveParent(
  chunk: string,
  payload: Record<string, unknown>,
  state: SynthesisState,
  reason: string,
): Promise<void> {
  if (!state.ledger || !state.jobId) return;
  const key = segmentKeyForCacheKey(
    chunkCacheKey(ensureChunkTerminalPunctuation(chunk), payload, cacheIdentity(payload)),
  );
  if (state.seen.has(key)) await state.ledger.supersede(state.jobId, key, reason);
}

/**
 * Synthesize + validate one segment.
 *
 * A segment is only cached (and only returned to the merge step) after the
 * machine check passed. A failed check is retried a few times; persistent
 * silence/truncation fails the job with the measured reasons instead of
 * silently shipping broken audio.
 */
function ensureChunkTerminalPunctuation(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (/[。！？!?…」”"')）\]】]$/.test(trimmed)) return trimmed;
  // Mid-sentence hard split: use a comma to cue a natural pause/declination
  // without implying a full stop.
  if (/[，,、；;：:]$/.test(trimmed)) return trimmed;
  return `${trimmed}。`;
}

async function synthesizeChunk(
  chunk: string,
  payload: Record<string, unknown>,
  workDir: string,
  state: SynthesisState,
  cache: TtsChunkCache | undefined,
  signal?: AbortSignal,
): Promise<SynthesizedPart> {
  throwIfAborted(signal);
  const speakChunk = ensureChunkTerminalPunctuation(chunk);
  const cacheKey = chunkCacheKey(speakChunk, payload, cacheIdentity(payload));
  const key = segmentKeyForCacheKey(cacheKey);
  const tag = key.slice(0, 12);
  const mp3Path = path.join(workDir, `chunk-${tag}.mp3`);

  // Register first-seen segments (top-level plan was registered up front;
  // adaptive split children appear later) so the ledger has an ordered plan.
  if (state.ledger && state.jobId && !state.seen.has(key)) {
    state.seen.add(key);
    await state.ledger.begin(state.jobId, [{ key, position: state.nextPosition, textChars: chunk.length }]);
    state.nextPosition += 1;
  }

  if (!state.forceRegenerate && cacheEnabled() && cache) {
    const hit = await cache.get(cacheKey);
    if (hit && hit.durationSec > 0 && looksLikeMp3(hit.audio)) {
      fs.writeFileSync(mp3Path, hit.audio);
      if (state.ledger && state.jobId) {
        await state.ledger.done(state.jobId, key, {
          cacheKey,
          durationSec: hit.durationSec,
          meanVolumeDb: hit.meanVolumeDb,
          maxVolumeDb: hit.maxVolumeDb,
          source: "cache",
        });
      }
      return { file: mp3Path, durationSec: hit.durationSec, text: chunk };
    }
  }

  const retries = qualityRetries();
  let lastIssues = "";
  let lastMismatchSignature = "";
  let sameMismatchCount = 0;
  try {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      throwIfAborted(signal);
      if (state.ledger && state.jobId) await state.ledger.running(state.jobId, key, attempt + 1);
      const res = await requestChunk({ ...payload, text: speakChunk }, signal);
      if (res.endpoint) {
        state.lastEndpoint = res.endpoint;
        state.onEndpoint?.(res.endpoint);
        console.log(`[tts] segment ${tag} endpoint=${res.endpoint}`);
      }
      throwIfAborted(signal);
      if (res.status === 429) {
        throw new Error("indexTTS2 配音服务正忙（上一段仍在生成），请稍后重试或缩短文本");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`indexTTS2 合成失败 (${res.status}): ${res.body.toString("utf8").slice(0, 400)}`);
      }

      await encodeChunkToMp3(res.body, mp3Path, workDir, tag);
      throwIfAborted(signal);
      let check;
      try {
        check = validateSegment(await inspectAudio(mp3Path), {
          textChars: chunk.length,
          format: { codec: "mp3", sampleRate: 48_000, channels: 1 },
        });
      } catch (err) {
        // Undecodable output is a broken segment too: retry it like a failed
        // quality check instead of failing the whole script immediately.
        lastIssues = String((err as Error)?.message ?? err).slice(0, 300);
        fs.rmSync(mp3Path, { force: true });
        if (attempt < retries) await sleepAbortable(500 * (attempt + 1), signal);
        continue;
      }
      if (check.ok) {
        // Text-accuracy gate: transcribe generated audio and compare to expected text.
        // Prevents "strange/wrong" speech from being cached or used as next segment base.
        const verify = await verifySegmentText(mp3Path, speakChunk);
        if (!verify.ok) {
          lastIssues = verify.issues.join("; ");
          const sig = textMismatchSignature(verify);
          sameMismatchCount = sig && sig === lastMismatchSignature ? sameMismatchCount + 1 : 1;
          lastMismatchSignature = sig;
          console.warn(`[tts] segment ${tag} text-verify failed (attempt ${attempt + 1}/${retries + 1}, sim=${verify.similarity.toFixed(3)}, backend=${verify.backend ?? "none"}, same=${sameMismatchCount}): ${lastIssues}`);
          console.warn(`[tts] segment ${tag} expected: ${speakChunk.slice(0, 120)}`);
          console.warn(`[tts] segment ${tag} transcript: ${(verify.transcript || "").slice(0, 120)}`);
          fs.rmSync(mp3Path, { force: true });
          const splittable = /text-mismatch|local-garble|missing-number|transcript-too-short|transcript-too-long/.test(lastIssues);
          const localGarble = verify.issues.some((issue) => issue.startsWith("local-garble:"));
          // Long-chunk tail collapse is deterministic: re-requesting the same
          // text rarely fixes a localized garbled burst and burns a full CPU
          // synthesis per retry. Let the adaptive layer split it by punctuation.
          if (localGarble && chunk.length > 40) {
            throw new TtsTextVerifyError(`text-verify failed (${lastIssues})`);
          }
          // P1-4: 连续 2 次同位/同类错读→按标点再拆小重合成（比盲重试更快收敛）
          if (splittable && sameMismatchCount >= 2 && chunk.length > 40) {
            throw new TtsTextVerifyError(`text-verify failed twice at same segment (same-mismatch=${sameMismatchCount}, ${lastIssues})`);
          }
          if (attempt < retries) {
            await sleepAbortable(500 * (attempt + 1), signal);
            continue;
          }
          // retries exhausted: throw with mismatch marker so adaptive layer can split.
          if (splittable) {
            throw new TtsTextVerifyError(`text-verify failed after retries (${lastIssues})`);
          }
          // fall through to generic failure below.
        } else {
          if (!verify.skipped) {
            console.log(`[tts] segment ${tag} text-verify ok (sim=${verify.similarity.toFixed(3)}, backend=${verify.backend ?? "?"})`);
          }

          // Speaker/timbre gate (P1-3): catch voice drift or wrong reference binding.
          let speakerOk = true;
          let speakerSimilarity: number | undefined;
          let speakerBackend: string | undefined;
          let speakerSkipped = true;
          let speakerIssues: string[] = [];
          if (speakerVerifyEnabled() && state.referenceHostPath) {
            const refCheck = await verifySpeakerSimilarity(mp3Path, state.referenceHostPath);
            speakerSkipped = Boolean(refCheck.skipped);
            speakerBackend = refCheck.backend;
            speakerSimilarity = refCheck.similarity;
            speakerIssues = refCheck.issues;
            // For long jobs also compare to the first accepted segment to catch gradual drift.
            if (refCheck.ok && state.firstSegmentAudioPath && fs.existsSync(state.firstSegmentAudioPath)) {
              const driftCheck = await verifySpeakerSimilarity(mp3Path, state.firstSegmentAudioPath);
              if (!driftCheck.skipped && driftCheck.similarity < refCheck.similarity) {
                speakerSimilarity = driftCheck.similarity;
                speakerBackend = `${refCheck.backend ?? "campplus"}+drift`;
              }
              if (!driftCheck.ok) {
                speakerIssues = [...speakerIssues, ...driftCheck.issues.map((i) => i.replace("speaker-mismatch", "speaker-drift"))];
              }
            }
            speakerOk = speakerIssues.length === 0;
            if (!speakerOk) {
              lastIssues = speakerIssues.join("; ");
              console.warn(`[tts] segment ${tag} speaker-verify failed (attempt ${attempt + 1}/${retries + 1}, sim=${(speakerSimilarity ?? 0).toFixed(3)}, backend=${speakerBackend ?? "none"}): ${lastIssues}`);
              fs.rmSync(mp3Path, { force: true });
              if (attempt < retries) {
                // Retry with safer prosody to reduce emotion-induced timbre drift.
                payload = { ...payload, emo_alpha: Math.max(0.2, Number((payload as any).emo_alpha ?? 0.65) * 0.7) };
                await sleepAbortable(500 * (attempt + 1), signal);
                continue;
              }
              // retries exhausted: fall through to failure below.
            } else if (!speakerSkipped) {
              console.log(`[tts] segment ${tag} speaker-verify ok (sim=${(speakerSimilarity ?? 1).toFixed(3)}, backend=${speakerBackend ?? "?"})`);
            }
          }

          if (speakerOk) {
            if (!state.firstSegmentAudioPath && fs.existsSync(mp3Path)) {
              const firstRef = path.join(workDir, `first-accepted-${tag}.mp3`);
              try { fs.copyFileSync(mp3Path, firstRef); state.firstSegmentAudioPath = firstRef; } catch { /* best-effort */ }
            }
            if (!state.forceRegenerate && cacheEnabled() && cache) {
              await cache.put({
                key: cacheKey,
                format: "mp3",
                audio: fs.readFileSync(mp3Path),
                durationSec: check.inspection.durationSec,
                textChars: chunk.length,
                meanVolumeDb: check.inspection.meanVolumeDb,
                maxVolumeDb: check.inspection.maxVolumeDb,
                checks: {
                  warnings: check.warnings,
                  integratedLufs: check.inspection.integratedLufs,
                  truePeakDb: check.inspection.truePeakDb,
                  loudnessRange: check.inspection.loudnessRange,
                  leadingSilenceSec: check.inspection.leadingSilenceSec,
                  trailingSilenceSec: check.inspection.trailingSilenceSec,
                  textVerify: { similarity: verify.similarity, backend: verify.backend, skipped: verify.skipped },
                  speakerVerify: { similarity: speakerSimilarity, backend: speakerBackend, skipped: speakerSkipped },
                },
              });
            }
            if (state.ledger && state.jobId) {
              await state.ledger.done(state.jobId, key, {
                cacheKey,
                durationSec: check.inspection.durationSec,
                meanVolumeDb: check.inspection.meanVolumeDb,
                maxVolumeDb: check.inspection.maxVolumeDb,
                source: "synthesized",
                issues: {
                  warnings: check.warnings,
                  integratedLufs: check.inspection.integratedLufs,
                  truePeakDb: check.inspection.truePeakDb,
                  leadingSilenceSec: check.inspection.leadingSilenceSec,
                  trailingSilenceSec: check.inspection.trailingSilenceSec,
                  textVerify: { similarity: verify.similarity, backend: verify.backend, skipped: verify.skipped },
                  speakerVerify: { similarity: speakerSimilarity, backend: speakerBackend, skipped: speakerSkipped },
                },
              });
            }
            return { file: mp3Path, durationSec: check.inspection.durationSec, text: chunk };
          }
        }
      } else {
        lastIssues = describeIssues(check);
        fs.rmSync(mp3Path, { force: true });
        if (attempt < retries) await sleepAbortable(500 * (attempt + 1), signal);
      }
    }
  } catch (err) {
    if (!(err instanceof TtsAbortedError) && !signal?.aborted && state.ledger && state.jobId) {
      await state.ledger.failed(state.jobId, key, String((err as Error)?.message ?? err), { issues: lastIssues });
    }
    throw err;
  }
  const message = `indexTTS2 第 ${Math.min(state.done + 1, state.total)}/${state.total} 段语音质量不合格（已重试 ${retries} 次）: ${lastIssues}`;
  if (state.ledger && state.jobId) await state.ledger.failed(state.jobId, key, message, { issues: lastIssues });
  throw new Error(message);
}

/** Decode the service response and encode one segment as MP3 48 kHz mono. */
async function encodeChunkToMp3(body: Buffer, mp3Path: string, workDir: string, tag: string): Promise<void> {
  const rawPath = path.join(workDir, `chunk-${tag}.raw`);
  fs.writeFileSync(rawPath, body);
  const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
  try {
    const args = ["-y", "-hide_banner", "-i", rawPath, "-ac", "1", "-ar", "48000"];
    const filters: string[] = [];
    const trim = silenceTrimFilter();
    if (trim) filters.push(trim);
    // Keep a small natural room tone tail and prevent abrupt sample-edge cuts.
    filters.push("apad=pad_dur=0.10");
    filters.push("afade=t=in:st=0:d=0.010");
    filters.push("areverse");
    filters.push("afade=t=in:st=0:d=0.080");
    filters.push("areverse");
    args.push("-af", filters.join(","));
    args.push("-c:a", "libmp3lame", "-b:a", MP3_BITRATE, mp3Path);
    const convert = await run(args, { command: ffmpegPath, timeoutSec: 120 });
    if (convert.code !== 0 || !fs.existsSync(mp3Path)) {
      throw new Error(`indexTTS2 语音转码失败: ${convert.stderr.slice(-300)}`);
    }
  } finally {
    fs.rmSync(rawPath, { force: true });
  }
}

/** Temp sibling that keeps the real extension, so ffmpeg can still infer the
 * muxer from the file name: foo.mp3 → foo.part.mp3. */
function partPath(output: string): string {
  const ext = path.extname(output);
  return ext ? `${output.slice(0, -ext.length)}.part${ext}` : `${output}.part`;
}

/** Final merge filter chain: optional local cleanup/EQ, then loudnorm once. */
export function buildTtsConcatFilter(audioEnhance?: AudioEnhanceSetting): string {
  const enhance = buildAudioEnhanceFilter(audioEnhance);
  return [enhance, "loudnorm=I=-16:TP=-1.5:LRA=11"].filter(Boolean).join(",");
}

/** Concatenate validated segments into a temp file, validate, then rename into
 * place. A crash mid-merge leaves only the `.part` file, never a truncated MP3
 * at the final path that a resume could mistake for finished audio. */
async function concatValidated(
  inputs: SynthesizedPart[],
  output: string,
  audioEnhance?: AudioEnhanceSetting,
): Promise<ReturnType<typeof validateMergedAudio>> {
  const part = partPath(output);
  try {
    // The pauses are real audio, so the merged duration must include them.
    const pausesMs = inputs.slice(0, -1).map((input) => joinPauseMs(input.text));
    await concatMp3s(inputs.map((input) => input.file), pausesMs, part, audioEnhance);
    const pauseSec = pausesMs.reduce((sum, ms) => sum + ms, 0) / 1000;
    const expectedSec = inputs.reduce((sum, input) => sum + input.durationSec, 0) + pauseSec;
    const merged = validateMergedAudio(await inspectAudio(part), expectedSec);
    if (!merged.ok) throw new Error(`indexTTS2 合并音频质量不合格: ${describeIssues(merged)}`);
    fs.renameSync(part, output);
    return merged;
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/** Encode one silence segment with the exact format of the speech segments,
 * so the concat demuxer can splice it without re-encoding drift. */
async function silenceMp3(ms: number, dir: string): Promise<string> {
  const file = path.join(dir, `.join-silence-${ms}ms.mp3`);
  if (fs.existsSync(file)) return file;
  const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
  const res = await run(
    [
      "-y", "-hide_banner", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
      "-t", (ms / 1000).toFixed(3),
      "-c:a", "libmp3lame", "-b:a", MP3_BITRATE, file,
    ],
    { command: ffmpegPath, timeoutSec: 60 },
  );
  if (res.code !== 0 || !fs.existsSync(file)) {
    throw new Error(`indexTTS2 生成段间停顿失败: ${res.stderr.slice(-300)}`);
  }
  return file;
}

/** Concatenate validated MP3 segments (with a prosodic pause at each join) and
 * level the whole clip once, so per-segment loudness differences cannot leave
 * audible steps at the joins. */
async function concatMp3s(
  inputs: string[],
  pausesMs: readonly number[],
  output: string,
  audioEnhance?: AudioEnhanceSetting,
): Promise<void> {
  if (!inputs.length) throw new Error("indexTTS2 没有可合并的语音分段");
  const dir = path.dirname(inputs[0]);
  const listPath = `${output}.concat.txt`;
  const silences: string[] = [];
  const entries: string[] = [];
  try {
    for (let index = 0; index < inputs.length; index += 1) {
      entries.push(inputs[index]);
      const pause = pausesMs[index] ?? 0;
      if (index < inputs.length - 1 && pause > 0) {
        const silence = await silenceMp3(pause, dir);
        if (!silences.includes(silence)) silences.push(silence);
        entries.push(silence);
      }
    }
    fs.writeFileSync(
      listPath,
      entries.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"),
    );
    const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
    const res = await run(
      [
        "-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", listPath,
        "-ar", "48000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", MP3_BITRATE,
        "-af", buildTtsConcatFilter(audioEnhance), output,
      ],
      { command: ffmpegPath, timeoutSec: 600 },
    );
    if (res.code !== 0 || !fs.existsSync(output)) {
      throw new Error(`indexTTS2 音频拼接失败: ${res.stderr.slice(-300)}`);
    }
  } finally {
    fs.rmSync(listPath, { force: true });
    for (const silence of silences) fs.rmSync(silence, { force: true });
  }
}
