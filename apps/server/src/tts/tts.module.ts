import { BadRequestException, Body, Controller, Get, Module, NotFoundException, OnModuleInit, Param, Post } from "@nestjs/common";
import type { LlmChatRequest, LlmChatResult } from "@openreel/plugin-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import { TtsRegistry } from "../registry/registry.module";
import { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { StorageModule } from "../storage/storage.module";
import { StorageService } from "../storage/storage.service";
import { LlmModule } from "../llm/llm.module";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { mapPool } from "../common/async-pool";
import { MockTtsAdapter } from "./mock-tts.adapter";
import { IndexTts2Adapter } from "./indextts2.adapter";
import { CosyVoiceAdapter } from "./cosyvoice.adapter";
import { builtinTtsContext, resolveTts } from "./adapter-context";

import { toSpokenNarration } from "./spoken-text";
import {
  buildExpandMessages,
  buildOralizeMessages,
  mergeOralScript,
  normalizeMinChars,
  sectionTargets,
  splitMarkdownSections,
  splitScriptSlices,
  spokenCharCount,
  trimScriptTo,
} from "./oralize";
import { probeVideoDurationUse, run } from "../render/ffmpeg.utils";
import { generateBgmTrack, type BgmMood } from "../render/bgm";

interface SynthesizeBody {
  text: string;
  voiceId?: string;
  adapterId?: string;
  speed?: number;
  /** Emotional style hint, e.g. neutral / calm / gentle / serious / friendly. */
  emotion?: string;
  /** Emotion intensity 0.01..2. */
  styleDegree?: number;
  /** Reference audio for voice cloning (local path, URL or base64). */
  promptWav?: string;
}

interface SpeakBody extends SynthesizeBody {
  /** Markdown/text content (alternative to text). */
  markdown?: string;
  /** Optional background music mood; mixed under speech when provided. */
  bgmMood?: BgmMood | "none";
  bgmVolume?: number;
  format?: "wav" | "mp3";
}

type TtsJobStatus = "queued" | "running" | "done" | "failed";

interface TtsJobRecord {
  id: string;
  status: TtsJobStatus;
  /** Spoken characters (normalized), useful for an ETA in the UI. */
  chars: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  durationSec?: number;
  url?: string;
  audioPath?: string;
  voiceId?: string;
  uploadId?: string;
  error?: string;
  /** Normalized request kept until the job finishes. */
  input?: SpeakBody;
}

interface ScriptBody {
  /** Source document (Markdown or plain text). */
  markdown?: string;
  text?: string;
  /** Minimum spoken length; defaults to 15k characters. */
  minChars?: number;
  /** Extra tone guidance, e.g. "轻松科普" / "第一人称测评". */
  style?: string;
  /** Parallel LLM requests; defaults to 3. */
  concurrency?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One oralization call can take minutes; give it room and retry once. */
const SCRIPT_TIMEOUT_MS = 300_000;

function normalizeSpeakText(body: SpeakBody): string {
  const raw = String(body?.markdown ?? body?.text ?? "").trim();
  if (!raw) return "";
  // Strip common markdown noise then normalize for speech.
  const noMd = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\|/g, " ")
    .replace(/[*_~]/g, "");
  return toSpokenNarration(noMd).trim();
}

@Controller("tts")
export class TtsController {
  constructor(
    private readonly registry: TtsRegistry,
    private readonly storage: StorageService,
    private readonly llm: OpencodeClient,
  ) {}

  @Get("adapters")
  adapters(): unknown {
    return this.registry.list().map((adapter) => ({ id: adapter.id, label: adapter.label }));
  }

  @Get("voices")
  async voices(): Promise<unknown> {
    const adapters = this.registry.list();
    const out: Array<{ adapterId: string; adapterLabel: string; voices: unknown[] }> = [];
    for (const adapter of adapters) {
      try {
        const voices = await adapter.voices(builtinTtsContext);
        out.push({ adapterId: adapter.id, adapterLabel: adapter.label, voices: voices.slice(0, 200) });
      } catch {
        out.push({ adapterId: adapter.id, adapterLabel: adapter.label, voices: [] });
      }
    }
    return out;
  }

  @Post("synthesize")
  async synthesize(@Body() body: SynthesizeBody): Promise<unknown> {
    if (!body?.text?.trim()) throw new BadRequestException("text 不能为空");
    try {
      const adapter = resolveTts(this.registry, body.adapterId);
      const dir = this.storage.uploadDir();
      this.storage.ensureDir(dir);
      const result = await adapter.synthesize(body.text, {
        voiceId: body.voiceId || "default",
        speed: body.speed,
        emotion: body.emotion ?? "neutral",
        styleDegree: typeof body.styleDegree === "number" ? Math.max(0.5, Math.min(0.6, body.styleDegree)) : 0.55,
        promptWav: body.promptWav,
      }, { dir, basename: crypto.randomUUID() }, builtinTtsContext);
      const name = path.basename(result.audioPath);
      return {
        audioPath: `uploads/${name}`,
        url: `/api/files/uploads/${encodeURIComponent(name)}`,
        durationSec: result.durationSec,
        voiceId: result.voiceId,
      };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(String((err as Error)?.message ?? err));
    }
  }

  /**
   * Markdown -> oral script (LLM rewrite, 15k+ chars by default).
   *
   * The document is split into ordered sections, each rewritten in parallel,
   * then expanded in further passes until the spoken minimum is reached.
   */
  @Post("script")
  async script(@Body() body: ScriptBody): Promise<unknown> {
    const markdown = String(body?.markdown ?? body?.text ?? "").trim();
    if (!markdown) throw new BadRequestException("markdown 不能为空");
    if (!hasOpencodeCredentials(this.llm)) {
      throw new BadRequestException("未配置可用的大模型（OpenCode），无法生成口播稿");
    }
    const minChars = normalizeMinChars(body.minChars);
    const sections = splitMarkdownSections(markdown);
    if (!sections.length) throw new BadRequestException("文档没有可朗读的内容");
    const targets = sectionTargets(sections.map((section) => section.length), minChars);
    const concurrency = Math.max(1, Math.min(6, Math.round(Number(body.concurrency) || 3)));

    let fallbackSections = 0;
    const parts = await mapPool(sections, concurrency, async (section, index) => {
      try {
        const result = await this.complete({
          model: "",
          maxTokens: 4_096,
          reasoningEffort: "low",
          timeoutMs: SCRIPT_TIMEOUT_MS,
          messages: buildOralizeMessages({
            section,
            index,
            total: sections.length,
            // Keep one request inside the model output limit; the expansion
            // passes below take care of the remaining length.
            targetChars: Math.min(targets[index], 3_500),
            style: body.style,
          }),
        });
        return result.content ?? "";
      } catch (err) {
        // One bad section must not lose the whole document.
        fallbackSections += 1;
        console.warn(
          `[tts] oralize section ${index + 1}/${sections.length} failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`,
        );
        return toSpokenNarration(section);
      }
    });

    let script = mergeOralScript(parts);
    if (!script) throw new BadRequestException("大模型没有返回口播稿，请重试");
    let passes = 0;
    const MAX_PASSES = 10;
    while (spokenCharCount(script) < minChars && passes < MAX_PASSES) {
      passes += 1;
      const slices = splitScriptSlices(script);
      if (!slices.length) break;
      const gap = minChars - spokenCharCount(script);
      const share = Math.ceil(gap / slices.length);
      const expanded = await mapPool(slices, concurrency, async (slice) => {
        const target = Math.min(Math.round(slice.length * 2 + 400), slice.length + share + 500);
        try {
          const result = await this.complete({
            model: "",
            maxTokens: 4_096,
            reasoningEffort: "low",
            timeoutMs: SCRIPT_TIMEOUT_MS,
            messages: buildExpandMessages({ script: slice, targetChars: target, style: body.style }),
          });
          // Never let an expansion pass shrink the script.
          const content = String(result.content ?? "").trim();
          return content.length >= slice.length ? content : slice;
        } catch (err) {
          fallbackSections += 1;
          console.warn(`[tts] oralize expansion failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
          return slice;
        }
      });
      script = mergeOralScript(expanded);
    }
    // "Around 25k": allow a 20% overshoot, then cut at a sentence boundary.
    script = trimScriptTo(script, Math.round(minChars * 1.2));

    const chars = spokenCharCount(script);
    return {
      script,
      chars,
      minChars,
      meetsMinimum: chars >= minChars,
      sections: sections.length,
      expansionPasses: passes,
      fallbackSections,
      warning:
        fallbackSections > 0
          ? `${fallbackSections} 个段落大模型生成失败，已用原文兜底`
          : chars < minChars
            ? `大模型输出不足：当前 ${chars} 字，未达到 ${minChars} 字`
            : undefined,
    };
  }

  /** Retry a completion once: long rewrites occasionally hit the gateway
   * timeout even though the model pool is healthy. */
  private async complete(req: LlmChatRequest, attempts = 2): Promise<LlmChatResult> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.llm.complete(req);
      } catch (err) {
        lastError = err;
        if (attempt + 1 < attempts) await sleep(1_500 * (attempt + 1));
      }
    }
    throw lastError;
  }

  /**
   * Text/Markdown -> speech (and optional BGM mix). Productized endpoint for
   * the "文字/MD 转语音" core feature.
   */
  @Post("speak")
  async speak(@Body() body: SpeakBody): Promise<unknown> {
    return this.synthesizeSpeech(body);
  }

  /**
   * Long-running speech job. A 25k-character script takes hours on CPU, far
   * beyond a reliable HTTP request; the job keeps running while the page
   * navigates and is polled through GET /tts/jobs/:id.
   */
  @Post("jobs")
  createJob(@Body() body: SpeakBody): { id: string; chars: number } {
    const text = normalizeSpeakText(body);
    if (!text) throw new BadRequestException("text/markdown 不能为空");
    const id = crypto.randomUUID();
    this.jobs.set(id, {
      id,
      status: "queued",
      chars: text.length,
      createdAt: Date.now(),
      input: { ...body, text, markdown: undefined },
    });
    this.pruneJobs();
    // One job at a time: the local TTS service serializes generation anyway.
    this.queue = this.queue.then(() => this.runJob(id)).catch(() => undefined);
    return { id, chars: text.length };
  }

  @Get("jobs/:id")
  job(@Param("id") id: string): unknown {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException("配音任务不存在或已过期");
    const started = job.startedAt ?? job.createdAt;
    return {
      id: job.id,
      status: job.status,
      chars: job.chars,
      elapsedSec: Math.round(((job.finishedAt ?? Date.now()) - started) / 1000),
      durationSec: job.durationSec,
      url: job.url,
      uploadId: job.uploadId,
      error: job.error,
    };
  }

  private readonly jobs = new Map<string, TtsJobRecord>();
  private queue: Promise<void> = Promise.resolve();

  private async runJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.status !== "queued" || !job.input) return;
    job.status = "running";
    job.startedAt = Date.now();
    try {
      const result = await this.synthesizeSpeech(job.input);
      job.status = "done";
      job.url = result.url;
      job.audioPath = result.audioPath;
      job.durationSec = result.durationSec;
      job.voiceId = result.voiceId;
      job.uploadId = result.uploadId;
    } catch (err) {
      job.status = "failed";
      job.error = String((err as Error)?.message ?? err);
    } finally {
      job.finishedAt = Date.now();
      job.input = undefined;
    }
  }

  /** Keep the newest finished jobs; running/queued ones are never dropped. */
  private pruneJobs(): void {
    const MAX_JOBS = 20;
    if (this.jobs.size <= MAX_JOBS) return;
    const finished = [...this.jobs.values()]
      .filter((job) => job.status === "done" || job.status === "failed")
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const job of finished) {
      if (this.jobs.size <= MAX_JOBS) break;
      this.jobs.delete(job.id);
    }
  }

  private async synthesizeSpeech(body: SpeakBody): Promise<{
    audioPath: string;
    url: string;
    durationSec: number;
    voiceId: string;
    text: string;
    chars: number;
    uploadId: string;
  }> {
    const text = normalizeSpeakText(body);
    if (!text) throw new BadRequestException("text/markdown 不能为空");
    try {
      const adapter = resolveTts(this.registry, body.adapterId);
      const dir = this.storage.uploadDir();
      this.storage.ensureDir(dir);
      const base = crypto.randomUUID();
      const voice = await adapter.synthesize(text, {
        voiceId: body.voiceId || "default",
        speed: body.speed,
        emotion: body.emotion ?? "neutral",
        styleDegree: typeof body.styleDegree === "number" ? Math.max(0.5, Math.min(0.6, body.styleDegree)) : 0.55,
        promptWav: body.promptWav,
      }, { dir, basename: base }, builtinTtsContext);

      let finalPath = voice.audioPath;
      let durationSec = voice.durationSec;
      const mood = (body.bgmMood && body.bgmMood !== "none") ? body.bgmMood : undefined;
      if (mood) {
        const bgmPath = path.join(dir, `${base}-bgm.wav`);
        await generateBgmTrack({ output: bgmPath, durationSec: Math.max(2, durationSec + 1), mood, volume: 0.16 });
        const mixed = path.join(dir, `${base}-mixed.wav`);
        const bgmVol = Math.max(0, Math.min(1, Number(body.bgmVolume ?? 0.18)));
        await run([
          "-y", "-i", voice.audioPath, "-i", bgmPath,
          "-filter_complex",
          `[1:a]volume=${bgmVol},apad[bg];[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2,aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo[a]`,
          "-map", "[a]", mixed,
        ], { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 120 });
        if (fs.existsSync(mixed)) {
          finalPath = mixed;
          durationSec = await probeVideoDurationUse(process.env.FFPROBE_PATH || "ffprobe", finalPath).catch(() => durationSec);
        }
      }

      if (body.format === "mp3") {
        const mp3 = finalPath.replace(/\.wav$/i, ".mp3");
        await run(["-y", "-i", finalPath, "-c:a", "libmp3lame", "-b:a", "192k", mp3], { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 });
        if (fs.existsSync(mp3)) {
          // The intermediate WAV is hundreds of MB for a 25k script.
          if (finalPath !== voice.audioPath) fs.rmSync(finalPath, { force: true });
          fs.rmSync(voice.audioPath, { force: true });
          finalPath = mp3;
        }
      }

      // Register the generated file in the SQLite uploads table: the TTS
      // output is a first-class stored asset, not just bytes on disk.
      const upload = this.storage.register(
        finalPath,
        path.basename(finalPath),
        "tts",
        fs.statSync(finalPath).size,
      );

      const name = path.basename(finalPath);
      return {
        audioPath: `uploads/${name}`,
        url: `/api/files/uploads/${encodeURIComponent(name)}`,
        durationSec,
        voiceId: voice.voiceId,
        text,
        chars: text.length,
        uploadId: upload.id,
      };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(String((err as Error)?.message ?? err));
    }
  }
}

@Module({
  imports: [StorageModule, LlmModule],
  controllers: [TtsController],
})
export class TtsModule implements OnModuleInit {
  constructor(
    private readonly registry: TtsRegistry,
    private readonly gpuLock: GpuResourceLockService,
  ) {}

  onModuleInit(): void {
    // Local TTS first: indexTTS2 default; CosyVoice optional (COSYVOICE_URL).
    this.registry.register(new MockTtsAdapter());
    this.registry.register(new IndexTts2Adapter({ gpuLock: this.gpuLock }));
    if (process.env.COSYVOICE_URL) {
      this.registry.register(new CosyVoiceAdapter());
    }
  }
}
