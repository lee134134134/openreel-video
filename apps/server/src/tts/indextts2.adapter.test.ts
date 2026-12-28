import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { IndexTts2Adapter, buildTtsConcatFilter, indexTts2Urls, joinPauseMs, silenceTrimFilter } from "./indextts2.adapter";
import { builtinTtsContext } from "./adapter-context";
import type { TtsChunkCache, TtsChunkCacheEntry } from "./tts-chunk-cache";
import type {
  TtsSegmentCompletion,
  TtsSegmentLedger,
  TtsSegmentPlanEntry,
  TtsSegmentRecord,
  TtsSegmentSummary,
} from "./tts-segment-ledger";

/** Minimal valid PCM WAV: a 440 Hz tone the quality gate accepts. */
function toneWav(seconds = 0.5, rate = 16_000): Buffer {
  const samples = Math.max(1, Math.floor(seconds * rate));
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.3 * 32767);
    buffer.writeInt16LE(value, 44 + i * 2);
  }
  return buffer;
}

/** Minimal valid PCM WAV of pure silence, used to simulate broken output. */
function silentWav(seconds = 0.15, rate = 16_000): Buffer {
  const samples = Math.floor(seconds * rate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

/** In-memory stand-in for the PostgreSQL per-segment ledger. */
class MemoryLedger implements TtsSegmentLedger {
  readonly entries = new Map<string, { status: string; attempts: number; source?: string; key: string }>();
  async begin(_jobId: string, segments: TtsSegmentPlanEntry[]): Promise<void> {
    for (const segment of segments) {
      if (!this.entries.has(segment.key)) {
        this.entries.set(segment.key, { status: "pending", attempts: 0, key: segment.key });
      }
    }
  }
  async running(_jobId: string, key: string, attempt: number): Promise<void> {
    const entry = this.entries.get(key) ?? { status: "running", attempts: 0, key };
    entry.status = "running";
    entry.attempts = attempt;
    this.entries.set(key, entry);
  }
  async done(_jobId: string, key: string, completion: TtsSegmentCompletion): Promise<void> {
    const entry = this.entries.get(key) ?? { status: "done", attempts: 0, key };
    entry.status = "done";
    entry.source = completion.source;
    this.entries.set(key, entry);
  }
  async failed(_jobId: string, key: string): Promise<void> {
    const entry = this.entries.get(key) ?? { status: "failed", attempts: 0, key };
    entry.status = "failed";
    this.entries.set(key, entry);
  }
  async supersede(_jobId: string, key: string): Promise<void> {
    const entry = this.entries.get(key) ?? { status: "superseded", attempts: 0, key };
    entry.status = "superseded";
    this.entries.set(key, entry);
  }
  async reset(_jobId: string, key: string): Promise<void> {
    const entry = this.entries.get(key) ?? { status: "pending", attempts: 0, key };
    entry.status = "pending";
    this.entries.set(key, entry);
  }
  async list(): Promise<TtsSegmentRecord[]> {
    return [];
  }
  async summary(): Promise<TtsSegmentSummary> {
    const values = [...this.entries.values()];
    const active = values.filter((entry) => entry.status !== "superseded");
    return {
      total: active.length,
      pending: active.filter((entry) => entry.status === "pending").length,
      running: active.filter((entry) => entry.status === "running").length,
      done: active.filter((entry) => entry.status === "done").length,
      failed: active.filter((entry) => entry.status === "failed").length,
      superseded: values.length - active.length,
    };
  }
}

/** In-memory stand-in for the PostgreSQL segment cache. */
class MemoryChunkCache implements TtsChunkCache {
  readonly entries = new Map<string, TtsChunkCacheEntry>();
  getCalls = 0;
  putCalls = 0;
  async get(key: string): Promise<TtsChunkCacheEntry | null> {
    this.getCalls += 1;
    return this.entries.get(key) ?? null;
  }
  async put(entry: TtsChunkCacheEntry): Promise<void> {
    this.putCalls += 1;
    this.entries.set(entry.key, entry);
  }
  async keys(): Promise<string[]> {
    return [...this.entries.keys()];
  }
  async prune(): Promise<void> {
    // Unbounded in tests.
  }
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

let server: http.Server;
let serverUrl = "";
let requests = 0;
let workDir = "";
let handler: Handler = () => {};
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "INDEXTTS2_URL",
  "INDEXTTS2_FALLBACK_URL",
  "INDEXTTS2_CONNECT_TIMEOUT_MS",
  "INDEXTTS2_CHUNK_CHARS",
  "INDEXTTS2_RETRY",
  "INDEXTTS2_BUSY_WAIT_MS",
  "INDEXTTS2_CACHE",
  "INDEXTTS2_SPEED",
  "INDEXTTS2_QUALITY_RETRIES",
  "INDEXTTS2_MAX_CHARS_PER_SEC",
  "INDEXTTS2_MAX_SEC_PER_CHAR",
  "INDEXTTS2_MIN_MEAN_VOLUME_DB",
  "INDEXTTS2_VOICES",
  "INDEXTTS2_VOICE_MAP",
  "INDEXTTS2_PROMPT_WAV",
  "INDEXTTS2_EMOTION_PROMPT_WAV",
  "INDEXTTS2_TRIM_SILENCE",
  "INDEXTTS2_TRIM_SILENCE_DB",
  "INDEXTTS2_TRIM_SILENCE_KEEP_MS",
  "INDEXTTS2_VERIFY_ASR",
  "INDEXTTS2_VERIFY_PYTHON",
  "INDEXTTS2_VERIFY_MODEL",
  "INDEXTTS2_VERIFY_LANG",
];

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  server = http.createServer((req, res) => {
    // The adapter waits for /health after the service restarts mid-chunk.
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      requests += 1;
      handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  serverUrl = `http://127.0.0.1:${address.port}`;
  process.env.INDEXTTS2_URL = serverUrl;
  process.env.INDEXTTS2_CHUNK_CHARS = "80";
  process.env.INDEXTTS2_RETRY = "0";
  delete process.env.INDEXTTS2_BUSY_WAIT_MS;
  process.env.INDEXTTS2_CACHE = "1";
  process.env.INDEXTTS2_QUALITY_RETRIES = "2";
  delete process.env.INDEXTTS2_MAX_CHARS_PER_SEC;
  delete process.env.INDEXTTS2_MAX_SEC_PER_CHAR;
  delete process.env.INDEXTTS2_MIN_MEAN_VOLUME_DB;
  delete process.env.INDEXTTS2_TRIM_SILENCE;
  delete process.env.INDEXTTS2_TRIM_SILENCE_DB;
  delete process.env.INDEXTTS2_TRIM_SILENCE_KEEP_MS;
  // These tests mock synthesis only; ASR text-verify is covered separately.
  process.env.INDEXTTS2_VERIFY_ASR = "0";
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  handler = (_req, res, body) => {
    const text = String((JSON.parse(body) as { text?: string }).text ?? "");
    // ~15 chars/sec: plausible slow narration inside the quality bounds.
    const seconds = Math.max(0.35, text.length / 15);
    res.writeHead(200, { "Content-Type": "audio/wav" });
    res.end(toneWav(seconds));
  };
});

afterEach(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
  requests = 0;
});

const LONG_TEXT = Array.from(
  { length: 8 },
  (_, index) => `第${index}句用于测试分段合成，包含足够多的字符来触发切分。`,
).join("");

function isMp3(file: string): boolean {
  const head = fs.readFileSync(file).subarray(0, 3);
  return (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
}

describe("IndexTts2Adapter", () => {
  it("builds the final merge filter with optional audioEnhance before loudnorm", () => {
    expect(buildTtsConcatFilter()).toBe("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(buildTtsConcatFilter(false)).toBe("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(buildTtsConcatFilter("bogus" as never)).toBe("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(buildTtsConcatFilter("voice")).toBe(
      "highpass=f=80,afftdn=nr=12:nf=-35:tn=1,equalizer=f=220:t=q:w=1:g=-1.5,equalizer=f=3000:t=q:w=1.2:g=2.5,loudnorm=I=-16:TP=-1.5:LRA=11",
    );
    expect(buildTtsConcatFilter("denoise")).toBe("afftdn=nr=12:nf=-35:tn=1,loudnorm=I=-16:TP=-1.5:LRA=11");
  });

  it("synthesizes and merges a short clip with audioEnhance enabled", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const adapter = new IndexTts2Adapter();
    const result = await adapter.synthesize(
      "音频增强合成测试。",
      { voiceId: "default", audioEnhance: "voice" },
      { dir: workDir, basename: "enhance" },
      builtinTtsContext,
    );
    expect(fs.existsSync(result.audioPath)).toBe(true);
    expect(isMp3(result.audioPath)).toBe(true);
    expect(result.durationSec).toBeGreaterThan(0);
  }, 90_000);

  it("builds the edge-silence trim filter from the configurable threshold", () => {
    // Conservative defaults: trim dead air but keep natural tail decay.
    expect(silenceTrimFilter()).toContain("start_threshold=-50dB");
    expect(silenceTrimFilter()).toContain("start_silence=0.120");
    expect(silenceTrimFilter()).toContain("start_silence=0.260");
    // Head and tail are both trimmed (reverse trick), padding is preserved.
    expect(silenceTrimFilter()).toContain("areverse");

    process.env.INDEXTTS2_TRIM_SILENCE_DB = "-30";
    process.env.INDEXTTS2_TRIM_SILENCE_KEEP_MS = "250";
    process.env.INDEXTTS2_TRIM_TAIL_KEEP_MS = "320";
    try {
      expect(silenceTrimFilter()).toContain("start_threshold=-30dB");
      expect(silenceTrimFilter()).toContain("start_silence=0.250");
      expect(silenceTrimFilter()).toContain("start_silence=0.320");
      // Out-of-range values are clamped instead of breaking ffmpeg.
      process.env.INDEXTTS2_TRIM_SILENCE_DB = "-5";
      expect(silenceTrimFilter()).toContain("start_threshold=-20dB");
    } finally {
      delete process.env.INDEXTTS2_TRIM_SILENCE_DB;
      delete process.env.INDEXTTS2_TRIM_SILENCE_KEEP_MS;
      delete process.env.INDEXTTS2_TRIM_TAIL_KEEP_MS;
    }

    process.env.INDEXTTS2_TRIM_SILENCE = "0";
    try {
      expect(silenceTrimFilter()).toBeUndefined();
    } finally {
      delete process.env.INDEXTTS2_TRIM_SILENCE;
    }
  });

  it("picks the join pause from the boundary punctuation", () => {
    // Longer breath after a sentence, shorter after a clause split.
    expect(joinPauseMs("第一句。")).toBe(360);
    expect(joinPauseMs("第一句！")).toBe(360);
    expect(joinPauseMs("他说：「好。」")).toBe(360);
    expect(joinPauseMs("前半句；")).toBe(200);
    expect(joinPauseMs("前半句，")).toBe(100);
    expect(joinPauseMs("前半句、")).toBe(100);
    expect(joinPauseMs("没有标点")).toBe(140);

    process.env.INDEXTTS2_JOIN_SILENCE_SENTENCE_MS = "400";
    process.env.INDEXTTS2_JOIN_SILENCE_SCALE = "0.5";
    try {
      expect(joinPauseMs("第一句。")).toBe(200);
    } finally {
      delete process.env.INDEXTTS2_JOIN_SILENCE_SENTENCE_MS;
      delete process.env.INDEXTTS2_JOIN_SILENCE_SCALE;
    }

    process.env.INDEXTTS2_JOIN_SILENCE = "0";
    try {
      expect(joinPauseMs("第一句。")).toBe(0);
    } finally {
      delete process.env.INDEXTTS2_JOIN_SILENCE;
    }
  });

  it("lists the voice-map keys when no explicit voice list is configured", async () => {
    const adapter = new IndexTts2Adapter();
    const previousVoices = process.env.INDEXTTS2_VOICES;
    const previousMap = process.env.INDEXTTS2_VOICE_MAP;
    try {
      delete process.env.INDEXTTS2_VOICES;
      process.env.INDEXTTS2_VOICE_MAP =
        "女声1=/samples/voices/女声1.wav,男声1=/samples/voices/男声1.wav,男声2=/samples/voices/男声2.wav";
      const voices = await adapter.voices(builtinTtsContext);
      expect(voices.map((voice) => voice.id)).toEqual(["女声1", "男声1", "男声2"]);
    } finally {
      if (previousVoices === undefined) delete process.env.INDEXTTS2_VOICES;
      else process.env.INDEXTTS2_VOICES = previousVoices;
      if (previousMap === undefined) delete process.env.INDEXTTS2_VOICE_MAP;
      else process.env.INDEXTTS2_VOICE_MAP = previousMap;
    }
  });

  it("misses the cache when the silence threshold changes", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const cache = new MemoryChunkCache();
    const adapter = new IndexTts2Adapter({ cache });
    process.env.INDEXTTS2_TRIM_SILENCE_DB = "-45";
    try {
      await adapter.synthesize(
        "缓存阈值测试。",
        { voiceId: "default" },
        { dir: workDir, basename: "trim-a" },
        builtinTtsContext,
      );
      const requestsAfterFirst = requests;
      const entriesAfterFirst = cache.entries.size;

      process.env.INDEXTTS2_TRIM_SILENCE_DB = "-35";
      await adapter.synthesize(
        "缓存阈值测试。",
        { voiceId: "default" },
        { dir: workDir, basename: "trim-b" },
        builtinTtsContext,
      );
      // A different threshold produces different audio: never reuse the old segment.
      expect(requests).toBeGreaterThan(requestsAfterFirst);
      expect(cache.entries.size).toBeGreaterThan(entriesAfterFirst);
    } finally {
      delete process.env.INDEXTTS2_TRIM_SILENCE_DB;
    }
  }, 90_000);

  it("records every segment in the durable ledger when a job id is given", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const ledger = new MemoryLedger();
    const adapter = new IndexTts2Adapter({ cache: new MemoryChunkCache(), ledger });

    await adapter.synthesize(
      "第一句用于分段入库测试。第二句继续验证记录。",
      { voiceId: "default", jobId: "job-ledger" },
      { dir: workDir, basename: "ledger" },
      builtinTtsContext,
    );

    const summary = await ledger.summary();
    expect(summary.total).toBeGreaterThan(0);
    expect(summary.done).toBe(summary.total);
    expect(summary.failed).toBe(0);
    expect([...ledger.entries.values()].every((entry) => entry.source === "synthesized")).toBe(true);
  }, 90_000);

  it("splits long text, merges to MP3 and reuses validated cached segments", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const cache = new MemoryChunkCache();
    const adapter = new IndexTts2Adapter({ cache });

    const first = await adapter.synthesize(
      LONG_TEXT,
      { voiceId: "default" },
      { dir: workDir, basename: "first" },
      builtinTtsContext,
    );
    expect(fs.existsSync(first.audioPath)).toBe(true);
    expect(first.audioPath).toMatch(/\.mp3$/);
    expect(isMp3(first.audioPath)).toBe(true);
    expect(first.durationSec).toBeGreaterThan(0);
    const firstRequests = requests;
    expect(firstRequests).toBeGreaterThan(1);
    // Every segment passed the gate before it was cached.
    expect(cache.entries.size).toBeGreaterThan(0);
    for (const entry of cache.entries.values()) {
      expect(entry.format).toBe("mp3");
      expect(entry.durationSec).toBeGreaterThan(0);
    }

    const second = await adapter.synthesize(
      LONG_TEXT,
      { voiceId: "default" },
      { dir: workDir, basename: "second" },
      builtinTtsContext,
    );
    expect(fs.existsSync(second.audioPath)).toBe(true);
    // Every chunk was already synthesized and validated: no new requests.
    expect(requests).toBe(firstRequests);
  }, 90_000);

  it("forces an explicit retake past cache without replacing the cached take", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const cache = new MemoryChunkCache();
    const adapter = new IndexTts2Adapter({ cache });
    const text = "这段需要重新合成而不是重放旧缓存。";

    await adapter.synthesize(
      text,
      { voiceId: "default" },
      { dir: workDir, basename: "cached-take" },
      builtinTtsContext,
    );
    const cachedTakeRequests = requests;
    const cacheGets = cache.getCalls;
    const cachePuts = cache.putCalls;
    expect(cachedTakeRequests).toBe(1);
    expect(cacheGets).toBe(1);
    expect(cachePuts).toBe(1);

    await adapter.synthesize(
      text,
      { voiceId: "default", forceRegenerate: true },
      { dir: workDir, basename: "fresh-retake" },
      builtinTtsContext,
    );
    expect(requests).toBe(cachedTakeRequests + 1);
    expect(cache.getCalls).toBe(cacheGets);
    expect(cache.putCalls).toBe(cachePuts);

    // A later normal request still reuses the original reviewed cache entry.
    await adapter.synthesize(
      text,
      { voiceId: "default" },
      { dir: workDir, basename: "normal-repeat" },
      builtinTtsContext,
    );
    expect(requests).toBe(cachedTakeRequests + 1);
    expect(cache.getCalls).toBe(cacheGets + 1);
    expect(cache.putCalls).toBe(cachePuts);
  }, 90_000);

  it("waits out a busy TTS service instead of failing the chunk", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    let busyLeft = 2;
    handler = (_req, res, body) => {
      if (busyLeft > 0) {
        busyLeft -= 1;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end('{"error":"配音服务正忙（上一段仍在生成），请稍后重试或缩短文本"}');
        return;
      }
      const text = String((JSON.parse(body) as { text?: string }).text ?? "");
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav(Math.max(0.35, text.length / 15)));
    };
    const adapter = new IndexTts2Adapter();
    process.env.INDEXTTS2_BUSY_WAIT_MS = "5000";
    try {
      const result = await adapter.synthesize(
        "等待忙碌服务空闲后再合成。",
        { voiceId: "default" },
        { dir: workDir, basename: "busy-wait" },
        builtinTtsContext,
      );
      // Two 429s, then the same chunk succeeds: the job was not lost.
      expect(requests).toBe(3);
      expect(fs.existsSync(result.audioPath)).toBe(true);
    } finally {
      delete process.env.INDEXTTS2_BUSY_WAIT_MS;
    }
  }, 20_000);

  it("reports a busy error only after the wait budget is exhausted", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    handler = (_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end('{"error":"配音服务正忙（上一段仍在生成），请稍后重试或缩短文本"}');
    };
    const adapter = new IndexTts2Adapter();
    process.env.INDEXTTS2_BUSY_WAIT_MS = "0";
    try {
      await expect(
        adapter.synthesize(
          "忙碌超时测试。",
          { voiceId: "default" },
          { dir: workDir, basename: "busy-timeout" },
          builtinTtsContext,
        ),
      ).rejects.toThrow(/正忙/);
    } finally {
      delete process.env.INDEXTTS2_BUSY_WAIT_MS;
    }
  }, 20_000);

  it("uses a slightly slower default speaking rate and honors INDEXTTS2_SPEED", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const speeds: Array<number | undefined> = [];
    handler = (_req, res, body) => {
      const parsed = JSON.parse(body) as { speed?: number; text?: string };
      speeds.push(parsed.speed);
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav(Math.max(0.35, String(parsed.text ?? "").length / 15)));
    };
    const adapter = new IndexTts2Adapter();
    const previous = process.env.INDEXTTS2_SPEED;
    try {
      await adapter.synthesize(
        "默认语速测试。",
        { voiceId: "default" },
        { dir: workDir, basename: "default-speed" },
        builtinTtsContext,
      );
      expect(speeds[speeds.length - 1]).toBeCloseTo(0.86);

      process.env.INDEXTTS2_SPEED = "0.8";
      await adapter.synthesize(
        "覆盖语速测试。",
        { voiceId: "default" },
        { dir: workDir, basename: "env-speed" },
        builtinTtsContext,
      );
      expect(speeds[speeds.length - 1]).toBeCloseTo(0.8);
    } finally {
      if (previous === undefined) delete process.env.INDEXTTS2_SPEED;
      else process.env.INDEXTTS2_SPEED = previous;
    }
  }, 90_000);

  it("maps each voice to its own reference wav, explicit promptWav first", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const sent: Array<{ promptWav?: string; emotionPromptWav?: string; lang?: string; engine?: string }> = [];
    handler = (_req, res, body) => {
      const parsed = JSON.parse(body) as {
        promptWav?: string;
        emotionPromptWav?: string;
        text?: string;
        lang?: string;
        engine?: string;
      };
      sent.push({
        promptWav: parsed.promptWav,
        emotionPromptWav: parsed.emotionPromptWav,
        lang: parsed.lang,
        engine: parsed.engine,
      });
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav(Math.max(0.35, String(parsed.text ?? "").length / 15)));
    };
    const adapter = new IndexTts2Adapter();
    const previousMap = process.env.INDEXTTS2_VOICE_MAP;
    const previousEmo = process.env.INDEXTTS2_EMOTION_PROMPT_WAV;
    try {
      process.env.INDEXTTS2_VOICE_MAP =
        "女声1=/samples/voices/女声1.wav, 男声2=/samples/voices/男声2.wav";
      await adapter.synthesize(
        "女声映射测试。",
        { voiceId: "女声1" },
        { dir: workDir, basename: "voice-map" },
        builtinTtsContext,
      );
      expect(sent[sent.length - 1].promptWav).toBe("/samples/voices/女声1.wav");

      await adapter.synthesize(
        "显式参考音测试。",
        { voiceId: "女声1", promptWav: "/tmp/explicit.wav" },
        { dir: workDir, basename: "voice-map-explicit" },
        builtinTtsContext,
      );
      expect(sent[sent.length - 1].promptWav).toBe("/tmp/explicit.wav");

      await adapter.synthesize(
        "未映射音色测试。",
        { voiceId: "默认男声1" },
        { dir: workDir, basename: "voice-map-unmapped" },
        builtinTtsContext,
      );
      expect(sent[sent.length - 1].promptWav).toBeUndefined();

      // Emotion reference is independent: identity from the voice map,
      // prosody from the emotion clip (request wins over the env default).
      process.env.INDEXTTS2_EMOTION_PROMPT_WAV = "/samples/emo-env.wav";
      await adapter.synthesize(
        "情感参考测试。",
        { voiceId: "女声1" },
        { dir: workDir, basename: "voice-map-emotion" },
        builtinTtsContext,
      );
      expect(sent[sent.length - 1]).toEqual({
        promptWav: "/samples/voices/女声1.wav",
        emotionPromptWav: "/samples/emo-env.wav",
        lang: "ZH",
        engine: "index",
      });

      await adapter.synthesize(
        "显式情感参考测试。",
        { voiceId: "女声1", emotionPromptWav: "/tmp/emo.wav" },
        { dir: workDir, basename: "voice-map-emotion-explicit" },
        builtinTtsContext,
      );
      expect(sent[sent.length - 1].emotionPromptWav).toBe("/tmp/emo.wav");
      expect(sent.every((request) => request.lang === "ZH" && request.engine === "index")).toBe(true);
    } finally {
      if (previousMap === undefined) delete process.env.INDEXTTS2_VOICE_MAP;
      else process.env.INDEXTTS2_VOICE_MAP = previousMap;
      if (previousEmo === undefined) delete process.env.INDEXTTS2_EMOTION_PROMPT_WAV;
      else process.env.INDEXTTS2_EMOTION_PROMPT_WAV = previousEmo;
    }
  }, 90_000);

  it("halves the chunk when the service dies on it instead of failing the job", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const ledger = new MemoryLedger();
    const adapter = new IndexTts2Adapter({ ledger });
    let succeeded = 0;
    const policies: Array<{ lang?: string; engine?: string }> = [];
    handler = (req, res, body) => {
      const parsed = JSON.parse(body) as { text?: string; lang?: string; engine?: string };
      policies.push({ lang: parsed.lang, engine: parsed.engine });
      const text = String(parsed.text ?? "");
      // Simulate an abrupt service disconnect on anything longer than 50 characters.
      if (text.length > 50) {
        req.socket.destroy();
        return;
      }
      succeeded += 1;
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav(Math.max(0.35, text.length / 15)));
    };

    const result = await adapter.synthesize(
      LONG_TEXT,
      { voiceId: "default", jobId: "job-adaptive" },
      { dir: workDir, basename: "adaptive" },
      builtinTtsContext,
    );

    expect(fs.existsSync(result.audioPath)).toBe(true);
    // The original chunks were too long; the job continued as smaller pieces.
    expect(succeeded).toBeGreaterThan(1);
    expect(policies.length).toBeGreaterThan(1);
    expect(policies.every((policy) => policy.lang === "ZH" && policy.engine === "index")).toBe(true);
    const summary = await ledger.summary();
    expect(summary.failed).toBe(0);
    expect(summary.superseded).toBeGreaterThan(0);
    expect([...ledger.entries.values()].some((entry) => entry.status === "failed")).toBe(false);
  }, 90_000);

  it("does not claim an unknown service interruption was caused by OOM", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    handler = (req) => {
      req.socket.destroy();
    };
    const adapter = new IndexTts2Adapter();
    let message = "";
    try {
      await adapter.synthesize(
        "短文本服务中断测试。",
        { voiceId: "default" },
        { dir: workDir, basename: "neutral-restart-error" },
        builtinTtsContext,
      );
    } catch (error) {
      message = String((error as Error).message);
    }

    expect(message).toContain("indexTTS2 服务在合成期间中断后恢复");
    expect(message).not.toContain("内存不足");
  }, 20_000);

  it("keeps progress within the total when chunks are re-split after the cap shrinks", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const adapter = new IndexTts2Adapter();
    handler = (req, res, body) => {
      const text = String((JSON.parse(body) as { text?: string }).text ?? "");
      // Abruptly disconnect long requests so the adapter lowers its chunk cap.
      if (text.length > 50) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav(Math.max(0.35, text.length / 15)));
    };

    const events: Array<[number, number]> = [];
    await adapter.synthesize(
      LONG_TEXT,
      { voiceId: "default", onProgress: (done, total) => events.push([done, total]) },
      { dir: workDir, basename: "progress" },
      builtinTtsContext,
    );

    expect(events.length).toBeGreaterThan(0);
    // "转换成功的音频比显示的总数还多" must never happen: done <= total always.
    for (const [done, total] of events) {
      expect(done).toBeLessThanOrEqual(total);
    }
    const [lastDone, lastTotal] = events[events.length - 1];
    expect(lastDone).toBe(lastTotal);
  }, 90_000);

  it("stops between segments when aborted and keeps finished segments cached", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const cache = new MemoryChunkCache();
    const adapter = new IndexTts2Adapter({ cache });
    const abort = new AbortController();

    await expect(
      adapter.synthesize(
        LONG_TEXT,
        {
          voiceId: "default",
          signal: abort.signal,
          onProgress: (done) => {
            // User presses 中断 after the first validated segment.
            if (done === 1) abort.abort();
          },
        },
        { dir: workDir, basename: "aborted" },
        builtinTtsContext,
      ),
    ).rejects.toThrow(/中断/);

    // The in-flight segment finished and was cached; nothing after it ran.
    expect(requests).toBe(1);
    expect(cache.entries.size).toBe(1);
  }, 90_000);

  it("retries a segment that fails the machine check before accepting it", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const adapter = new IndexTts2Adapter();
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(200, { "Content-Type": "audio/wav" });
      // First segment is silent (broken), the retry is audible.
      res.end(calls === 1 ? silentWav() : toneWav(1));
    };

    const result = await adapter.synthesize(
      "质量重试测试。",
      { voiceId: "default" },
      { dir: workDir, basename: "quality-retry" },
      builtinTtsContext,
    );

    expect(fs.existsSync(result.audioPath)).toBe(true);
    expect(calls).toBe(2);
  }, 90_000);

  it("rejects a segment that never passes the machine check", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const adapter = new IndexTts2Adapter();
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(silentWav());
    };

    await expect(
      adapter.synthesize(
        "这段语音始终是静音。",
        { voiceId: "default" },
        { dir: workDir, basename: "quality-fail" },
        builtinTtsContext,
      ),
    ).rejects.toThrow(/质量不合格/);
    // 1 attempt + 2 retries, and nothing was cached or merged.
    expect(requests).toBe(3);
    expect(fs.readdirSync(workDir).filter((name) => name.endsWith(".mp3"))).toHaveLength(0);
  }, 90_000);

  it("accepts two TTS hosts in preference order and trims trailing slashes", () => {
    const savedUrl = process.env.INDEXTTS2_URL;
    const savedFallback = process.env.INDEXTTS2_FALLBACK_URL;
    process.env.INDEXTTS2_URL = "http://127.0.0.1:8787/, http://192.168.1.23:8787";
    process.env.INDEXTTS2_FALLBACK_URL = "http://127.0.0.1:9787/";
    try {
      expect(indexTts2Urls()).toEqual([
        "http://127.0.0.1:8787",
        "http://192.168.1.23:8787",
        "http://127.0.0.1:9787",
      ]);
    } finally {
      if (savedUrl === undefined) delete process.env.INDEXTTS2_URL;
      else process.env.INDEXTTS2_URL = savedUrl;
      if (savedFallback === undefined) delete process.env.INDEXTTS2_FALLBACK_URL;
      else process.env.INDEXTTS2_FALLBACK_URL = savedFallback;
    }
  });

  it("fails over to the second host when the first refuses connections", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const savedUrl = process.env.INDEXTTS2_URL;
    process.env.INDEXTTS2_URL = `http://127.0.0.1:1,${serverUrl}`;
    process.env.INDEXTTS2_CONNECT_TIMEOUT_MS = "300";
    try {
      const adapter = new IndexTts2Adapter();
      const result = await adapter.synthesize(
        "双机热备：第一台不在线时，第二台继续配音。",
        { voiceId: "default" },
        { dir: workDir, basename: "failover-down" },
        builtinTtsContext,
      );

      expect(fs.existsSync(result.audioPath)).toBe(true);
      expect(requests).toBeGreaterThan(0);
      expect(isMp3(result.audioPath)).toBe(true);
    } finally {
      process.env.INDEXTTS2_URL = savedUrl!;
      delete process.env.INDEXTTS2_CONNECT_TIMEOUT_MS;
    }
  }, 90_000);

  it("retries on the other machine when the primary answers 5xx", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    let badRequests = 0;
    const bad = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        badRequests += 1;
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("out of memory");
      });
    });
    await new Promise<void>((resolve) => bad.listen(0, "127.0.0.1", resolve));
    const address = bad.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const savedUrl = process.env.INDEXTTS2_URL;
    process.env.INDEXTTS2_URL = `http://127.0.0.1:${address.port},${serverUrl}`;
    try {
      const adapter = new IndexTts2Adapter();
      const result = await adapter.synthesize(
        "主节点返回 500 时，备用节点继续完成这一段。",
        { voiceId: "default" },
        { dir: workDir, basename: "failover-5xx" },
        builtinTtsContext,
      );

      expect(fs.existsSync(result.audioPath)).toBe(true);
      expect(badRequests).toBe(1);
      expect(isMp3(result.audioPath)).toBe(true);
    } finally {
      process.env.INDEXTTS2_URL = savedUrl!;
      await new Promise<void>((resolve) => bad.close(() => resolve()));
    }
  }, 90_000);
});
