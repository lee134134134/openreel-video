import { BadRequestException, Body, Controller, Delete, Get, Module, NotFoundException, OnModuleInit, Param, Post, Put, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import type { LlmChatRequest, LlmChatResult, SkillInput } from "@openreel/plugin-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import { TtsRegistry } from "../registry/registry.module";
import { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { StorageModule } from "../storage/storage.module";
import { StorageService } from "../storage/storage.service";
import { DatabaseService } from "../database/database.module";
import { GenerationJobsService, type GenerationJobStatus } from "../jobs/generation-jobs.service";
import { LlmModule } from "../llm/llm.module";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { resolveWorkflowContractText, resolveWorkflowSkills } from "../llm/workflow-skills";
import { mapPool } from "../common/async-pool";
import { MockTtsAdapter } from "./mock-tts.adapter";
import { IndexTts2Adapter, TtsAbortedError } from "./indextts2.adapter";
import { CosyVoiceAdapter } from "./cosyvoice.adapter";
import { TtsChunkCacheStore } from "./tts-chunk-cache";
import { TtsSegmentLedgerStore, reconcileTtsLedger } from "./tts-segment-ledger";
import { builtinTtsContext, resolveTts } from "./adapter-context";
import { markLegacy } from "../common/legacy-api";

import { ensureTerminalPunctuationForSpeech, toSpokenNarration, validateSpokenTextIntegrity } from "./spoken-text";
import { applyPronunciationMap } from "./tts-pronunciation";
import {
  buildExpandMessages,
  buildOralizeMessages,
  mergeOralScript,
  normalizeMinChars,
  oralizeSectionMaxChars,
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
  /** Separate emotion/prosody reference audio (identity stays promptWav). */
  emotionPromptWav?: string;
  /** Optional local FFmpeg cleanup preset (afftdn + EQ) on the final merged audio. */
  audioEnhance?: import("@openreel/plugin-sdk").AudioEnhanceSetting;
}

interface SpeakBody extends SynthesizeBody {
  /** Explicit retake: synthesize fresh audio instead of replaying cached chunks. */
  forceRegenerate?: boolean;
  /** Stable client segment identity, persisted with the job input for recovery. */
  segmentId?: string;
  /** Text revision identity for which this take was requested. */
  sourceRevision?: string;
  /** Immutable identity for this generation attempt. */
  takeId?: string;
  /** Markdown/text content (alternative to text). */
  markdown?: string;
  /** Optional background music mood; mixed under speech when provided. */
  bgmMood?: BgmMood | "none";
  bgmVolume?: number;
  format?: "wav" | "mp3";
  /** Owning project: a finished job attaches its audio to that project's draft. */
  projectId?: string;
}

type TtsJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
type TtsReviewStatus = "pending" | "accepted" | "rejected";

function safeTtsIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const identity = value.trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(identity) ? identity : undefined;
}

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
  /** Owning project, so a completed job can be linked back to its script draft. */
  projectId?: string;
  /** Reviewed-script segment identity, kept after `input` is cleared on done. */
  segmentId?: string;
  sourceRevision?: string;
  takeId?: string;
  /** Per-take editorial review, stored in the same recoverable job record. */
  reviewStatus?: TtsReviewStatus;
  reviewedAt?: number;
  reviewNote?: string;
  error?: string;
  /** 0..1 across synthesized chunks; absent until the first chunk finishes. */
  progress?: number;
  chunkDone?: number;
  chunkTotal?: number;
  /** Automatic resume attempts after a network/sleep interruption. */
  attempts?: number;
  /** Consecutive transient auto-resumes; reset after any segment makes progress. */
  consecutiveAutoResumes?: number;
  /** Last TTS endpoint that actually served a segment (M6 multi-host observability). */
  lastEndpoint?: string;
  endpointsHit?: string[];
  /** Text-integrity warnings detected on input/normalized narration. */
  warnings?: string[];
  /** Sentence-aligned narration cues (timestamps in seconds) for subtitles. */
  cues?: NarrationCue[];
  /** Normalized request kept until the job finishes. */
  input?: SpeakBody;
}

export interface NarrationCue {
  text: string;
  startTime: number;
  endTime: number;
  index: number;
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
  /** Active creative skills for oral-script writing. */
  skills?: SkillInput[];
  /** Owning project so the job can be restored after a refresh. */
  projectId?: string;
}

interface OralizeCheckpoint {
  version: 1;
  phase: "initial" | "expansion";
  initialParts?: Array<string | null>;
  script?: string;
  expansionPasses?: number;
  expansionParts?: Array<string | null>;
}

interface ScriptDraftBody {
  projectId?: string;
  script?: string;
  docName?: string | null;
  docSource?: string | null;
}

/** The generated audio linked into the document -> script -> audio chain. */
interface ScriptAudioBody {
  projectId?: string;
  uploadId?: string | null;
  url?: string | null;
  voiceId?: string | null;
  durationSec?: number | null;
  chars?: number | null;
  jobId?: string | null;
}

interface ScriptDraftRow {
  script?: string;
  doc_name?: string | null;
  doc_source?: string | null;
  audio_upload_id?: string | null;
  audio_url?: string | null;
  audio_voice_id?: string | null;
  audio_duration_sec?: number | string | null;
  audio_chars?: number | string | null;
  audio_job_id?: string | null;
  audio_updated_at?: string | null;
  updated_at?: string;
}

const ORALIZE_JOB_KIND = "oralize_script";

/** Drafts are per project; a session without a project shares one bucket. */
function scriptDraftKey(projectId?: string): string {
  return String(projectId ?? "").trim() || "default";
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Consecutive network/service interruptions tolerated before surfacing a
 * retryable failure. Long CPU-TTS jobs can run for hours; a few independent
 * container/socket blips must not exhaust the entire job's retry budget.
 * The counter resets whenever a segment completes, so a permanently-down
 * service still terminates after a bounded number of consecutive failures.
 */
const MAX_TTS_AUTO_RESUME = Math.max(0, Number(process.env.INDEXTTS2_MAX_AUTO_RESUME ?? 8) || 0);

/** Errors that mean "the machine slept / the local service blipped", not "bad input". */
function isTransientTtsError(message: string): boolean {
  return /超时|timeout|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|服务不可达|连接中断|网络|429|正忙|busy|restart|重启/i.test(
    message,
  );
}

/** One oralization call can take minutes; give it room and retry once. */
const SCRIPT_TIMEOUT_MS = 300_000;
/** Completion budget for one oralize call. Reasoning models spend part of the
 * budget on reasoning_content, so 4096 tokens often returns finish=length with
 * no answer text; 8192 leaves room for ~2.5k characters of speech. */
const ORALIZE_MAX_TOKENS = 8_192;
/** Longest single-section rewrite target; keeps one reply inside the budget. */
const ORALIZE_SECTION_TARGET_CHARS = 2_400;
/** Whole oralize job deadline. Past this, keep what we have and stop expanding
 * instead of looping for hours on a degraded free pool. */
const ORALIZE_BUDGET_MS = Math.max(60_000, Number(process.env.ORALIZE_BUDGET_MS ?? 20 * 60_000) || 20 * 60_000);


function normalizeSpeakText(body: SpeakBody): string {
  const raw = String(body?.markdown ?? body?.text ?? "").trim();
  if (!raw) return "";
  const rawIssues = validateSpokenTextIntegrity(raw);
  if (rawIssues.length > 0) {
    console.warn(`[tts] input text integrity warnings: ${rawIssues.map((i) => `${i.code}:${i.message}`).join(" | ")}`);
  }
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
  const pronounced = applyPronunciationMap(noMd);
  const normalized = ensureTerminalPunctuationForSpeech(toSpokenNarration(pronounced).trim());
  const normalizedIssues = validateSpokenTextIntegrity(normalized);
  if (normalizedIssues.some((i) => i.code === "dangling_ending" || i.code === "suspicious_short_tail")) {
    console.warn(`[tts] normalized text still looks truncated: ${normalized.slice(-40)}`);
  }
  return normalized;
}

/** Deduplicated integrity issues for both the raw input and normalized speech. */
export function collectIntegrityIssues(body: SpeakBody): Array<{ code: string; message: string }> {
  const raw = String(body?.markdown ?? body?.text ?? "").trim();
  if (!raw) return [];
  const normalized = normalizeSpeakText(body);
  const issues = [
    ...validateSpokenTextIntegrity(raw),
    ...validateSpokenTextIntegrity(normalized),
  ];
  const unique = new Map<string, { code: string; message: string }>();
  for (const issue of issues) unique.set(`${issue.code}:${issue.message}`, { code: issue.code, message: issue.message });
  return [...unique.values()];
}

function collectIntegrityWarnings(body: SpeakBody): string[] {
  return collectIntegrityIssues(body).map((issue) => issue.message);
}

/**
 * Align narration sentences to the final audio duration by character weight.
 * Deterministic and dependency-free; used for auto-generated subtitle cues.
 */
export function buildNarrationCues(text: string, durationSec?: number): NarrationCue[] {
  const spoken = String(text ?? "").trim();
  const total = Number(durationSec);
  if (!spoken || !Number.isFinite(total) || total <= 0) return [];
  const sentences = spoken
    .split(/(?<=[。！？!?；;…])\s*|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const parts = sentences.length ? sentences : [spoken];
  const weights = parts.map((part) => Math.max(1, [...part].length));
  const weightSum = weights.reduce((sum, value) => sum + value, 0);
  let cursor = 0;
  const round = (value: number): number => Math.round(value * 100) / 100;
  return parts.map((part, index) => {
    const share = (weights[index] / weightSum) * total;
    const startTime = round(cursor);
    const isLast = index === parts.length - 1;
    cursor += share;
    const endTime = isLast ? round(total) : Math.max(startTime + 0.1, round(cursor));
    return { index, text: part, startTime, endTime };
  });
}

@Controller("tts")
export class TtsController implements OnModuleInit {
  private readonly oralizeOwner = `tts-oralize:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  private readonly oralizeLeaseMs = Math.max(30_000, Number(process.env.TTS_ORALIZE_LEASE_MS ?? 120_000) || 120_000);
  private readonly oralizeHeartbeats = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly registry: TtsRegistry,
    private readonly storage: StorageService,
    private readonly llm: OpencodeClient,
    private readonly db: DatabaseService,
    private readonly generationJobs: GenerationJobsService,
  ) {}

  /**
   * Recover jobs persisted by a previous process. A long CPU synthesis can run
   * for hours; a server restart must not turn it into a "task not found" error
   * in the still-open page. Running jobs are re-queued and the UI keeps polling
   * the same id, so the task stays 进行中 without a page refresh.
   */
  onModuleInit(): void {
    void (async () => {
      try {
        await this.restoreJobs();
        await this.resumeOralizeJobs();
      } catch (err) {
        console.warn(`[tts] 恢复任务失败（DB 不可用时跳过）: ${String((err as Error)?.message ?? err).slice(0, 240)}`);
      }
    })();
  }

  @Get("adapters")
  adapters(): unknown {
    return this.registry.list().map((adapter) => ({ id: adapter.id, label: adapter.label }));
  }

  /** Deterministic text-integrity check for the editor (debounced by the UI). */
  @Post("integrity")
  integrity(@Body() body: SpeakBody): unknown {
    const raw = String(body?.markdown ?? body?.text ?? "").trim();
    if (!raw) return { warnings: [], issues: [], chars: 0 };
    const normalized = normalizeSpeakText(body);
    const issues = collectIntegrityIssues(body);
    return { warnings: issues.map((issue) => issue.message), issues, chars: [...normalized].length };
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

  /**
   * Canonical synchronous synthesis route.
   *
   * Accepts `text` or `markdown`, voice/style hints, optional BGM mixing and
   * output format. Returns the superset `{audioPath, url, durationSec, voiceId,
   * text, chars, uploadId}` so callers of the retired `/tts/speak` keep working.
   */
  @Post("synthesize")
  async synthesize(@Body() body: SpeakBody): Promise<unknown> {
    return this.synthesizeSpeech(body);
  }

  /**
   * Markdown -> oral script (LLM rewrite, 15k+ chars by default).
   *
   * The document is split into ordered sections, each rewritten in parallel,
   * then expanded in further passes until the spoken minimum is reached.
   * The job (input + result) lives in SQLite, so a restart can resume it.
   * Runs in background: the client polls GET /tts/script/jobs/:id.
   */
  @Post("script")
  async script(@Body() body: ScriptBody): Promise<unknown> {
    const markdown = String(body?.markdown ?? body?.text ?? "").trim();
    if (!markdown) throw new BadRequestException("markdown 不能为空");
    const projectId = String(body?.projectId ?? "").trim() || undefined;
    // A retried request (for example after a lost response or a quick refresh)
    // must attach to the same live job, not enqueue a second full rewrite.
    const active = await this.generationJobs.listRecoverable<ScriptBody>(ORALIZE_JOB_KIND);
    const duplicate = active.find((candidate) =>
      candidate.projectId === projectId &&
      String(candidate.input?.markdown ?? candidate.input?.text ?? "").trim() === markdown &&
      normalizeMinChars(candidate.input?.minChars) === normalizeMinChars(body?.minChars),
    );
    if (duplicate) return duplicate;
    const job = await this.generationJobs.create(
      ORALIZE_JOB_KIND,
      { ...body, markdown, text: undefined, projectId },
      { stage: "生成口播稿", projectId },
    );
    // Fire-and-forget: the generation keeps running after a page refresh.
    void this.runOralizeJob(job.id, body).catch((err) => {
      console.warn(
        `[tts] oralize job ${job.id} failed: ${String((err as Error)?.message ?? err).slice(0, 240)}`,
      );
    });
    const current = await this.generationJobs.get(job.id);
    return current ?? { id: job.id, status: "queued", stage: "生成口播稿", projectId };
  }

  @Get("script/jobs")
  async listScriptJobs(): Promise<unknown> {
    return await this.generationJobs.list(ORALIZE_JOB_KIND);
  }

  @Get("script/jobs/:id")
  async scriptJob(@Param("id") id: string): Promise<unknown> {
    const job = await this.generationJobs.get(id);
    if (!job) throw new NotFoundException("口播稿任务不存在或已过期");
    return job;
  }

  /** Cancel a queued/running oral-script job. The background loop stops at the
   * next section/pass boundary and never overwrites the cancelled status. */
  @Delete("script/jobs/:id")
  async cancelScriptJob(@Param("id") id: string): Promise<unknown> {
    const job = await this.generationJobs.get(id);
    if (!job) throw new NotFoundException("口播稿任务不存在或已过期");
    if (job.status === "done" || job.status === "failed" || job.status === "cancelled") return job;
    const updated = await this.generationJobs.update(id, {
      status: "cancelled",
      stage: "已取消",
      error: "用户取消",
    });
    return updated ?? job;
  }

  /** Resume a cancelled/failed oral-script job from its durable checkpoint. */
  @Post("script/jobs/:id/resume")
  async resumeScriptJob(@Param("id") id: string): Promise<unknown> {
    const job = await this.generationJobs.get<ScriptBody, OralizeCheckpoint>(id);
    if (!job) throw new NotFoundException("口播稿任务不存在或已过期");
    if (job.status === "done" || job.status === "queued" || job.status === "running") return job;
    if (!job.input) throw new BadRequestException("任务缺少输入，无法恢复");
    const queued = await this.generationJobs.update(id, {
      status: "queued",
      stage: "从检查点恢复",
      error: "",
    });
    void this.runOralizeJob(id, job.input).catch((err) => {
      console.warn(`[tts] resumed oralize job ${id} failed: ${String((err as Error)?.message ?? err).slice(0, 240)}`);
    });
    return queued ?? job;
  }

  /**
   * The saved 口播稿 draft for one project. Persisted in SQLite so a page
   * refresh (or a different browser) restores the script instead of losing a
   * possibly 25k-character edit.
   */
  @Get("script/draft")
  async scriptDraft(@Query("projectId") projectId?: string): Promise<unknown> {
    const row = await this.db.get<ScriptDraftRow>(
      `SELECT script, doc_name, doc_source, audio_upload_id, audio_url, audio_voice_id,
              audio_duration_sec, audio_chars, audio_job_id, audio_updated_at, updated_at
         FROM tts_script_drafts WHERE project_id = ?`,
      [scriptDraftKey(projectId)],
    );
    // Always the current draft state (empty when nothing was saved): the client
    // can then reset the panel on a project switch without special cases.
    return {
      script: String(row?.script ?? ""),
      docName: row?.doc_name ?? null,
      docSource: row?.doc_source ?? null,
      audio: this.draftAudioView(row),
      updatedAt: String(row?.updated_at ?? ""),
    };
  }

  @Put("script/draft")
  async saveScriptDraft(@Body() body: ScriptDraftBody): Promise<unknown> {
    const projectId = scriptDraftKey(body?.projectId);
    const script = String(body?.script ?? "");
    const docName = body?.docName ?? null;
    const docSource = body?.docSource ?? null;
    const now = this.db.now();
    const existing = await this.db.get<{ script?: string }>(
      "SELECT script FROM tts_script_drafts WHERE project_id = ?",
      [projectId],
    );
    await this.db.run(
      `INSERT INTO tts_script_drafts (project_id, script, doc_name, doc_source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         script = excluded.script,
         doc_name = excluded.doc_name,
         doc_source = excluded.doc_source,
         updated_at = excluded.updated_at`,
      [projectId, script, docName, docSource, now],
    );
    if (script.trim() && String(existing?.script ?? "") !== script) {
      await this.snapshotDraftVersion(projectId, script, docName, docSource, now);
    }
    return { script, docName, docSource, updatedAt: now };
  }

  /** Record a script snapshot for version history (deduplicated, max 20). */
  private async snapshotDraftVersion(
    projectId: string,
    script: string,
    docName: string | null,
    docSource: string | null,
    now: string,
  ): Promise<void> {
    if (!script.trim()) return;
    try {
      await this.db.run(
        `INSERT INTO tts_script_draft_versions (id, project_id, script, doc_name, doc_source, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), projectId, script, docName, docSource, now],
      );
      await this.db.run(
        `DELETE FROM tts_script_draft_versions
          WHERE project_id = ?
            AND id NOT IN (
              SELECT id FROM tts_script_draft_versions
               WHERE project_id = ?
               ORDER BY created_at DESC
               LIMIT 20
            )`,
        [projectId, projectId],
      );
    } catch (err) {
      console.warn(`[tts] 保存口播稿版本失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  /** Saved 口播稿 versions (newest first, without full script bodies). */
  @Get("script/draft/versions")
  async scriptDraftVersions(@Query("projectId") projectId?: string): Promise<unknown> {
    const key = scriptDraftKey(projectId);
    const rows = await this.db.query<{
      id?: string;
      script?: string;
      doc_name?: string | null;
      doc_source?: string | null;
      created_at?: string;
    }>(
      `SELECT id, script, doc_name, doc_source, created_at
         FROM tts_script_draft_versions
        WHERE project_id = ?
        ORDER BY created_at DESC
        LIMIT 20`,
      [key],
    );
    return rows.map((row) => {
      const script = String(row.script ?? "");
      return {
        id: String(row.id ?? ""),
        chars: script.replace(/\s+/g, "").length,
        preview: script.replace(/\s+/g, " ").slice(0, 120),
        docName: row.doc_name ?? null,
        createdAt: String(row.created_at ?? ""),
      };
    });
  }

  /** Restore a previous script version into the active draft. */
  @Post("script/draft/versions/:id/restore")
  async restoreScriptDraftVersion(
    @Param("id") id: string,
    @Body() body: { projectId?: string },
  ): Promise<unknown> {
    const key = scriptDraftKey(body?.projectId);
    const row = await this.db.get<{
      script?: string;
      doc_name?: string | null;
      doc_source?: string | null;
    }>(
      `SELECT script, doc_name, doc_source
         FROM tts_script_draft_versions
        WHERE id = ? AND project_id = ?`,
      [id, key],
    );
    if (!row) throw new NotFoundException("口播稿版本不存在");
    const script = String(row.script ?? "");
    const docName = row.doc_name ?? null;
    const docSource = row.doc_source ?? null;
    const now = this.db.now();
    await this.db.run(
      `INSERT INTO tts_script_drafts (project_id, script, doc_name, doc_source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         script = excluded.script,
         doc_name = excluded.doc_name,
         doc_source = excluded.doc_source,
         updated_at = excluded.updated_at`,
      [key, script, docName, docSource, now],
    );
    await this.snapshotDraftVersion(key, script, docName, docSource, now);
    return this.scriptDraft(body?.projectId);
  }

  /**
   * Link generated audio into the project's draft chain. The file itself is
   * already a durable uploads-table asset; this row is what makes the mapping
   * (document -> script -> audio) survive a page refresh or another browser.
   */
  @Put("script/audio")
  async saveScriptAudio(@Body() body: ScriptAudioBody): Promise<unknown> {
    return await this.attachDraftAudio(scriptDraftKey(body?.projectId), body ?? {});
  }

  /** Drop the audio link (e.g. after the draft was deleted or saved to media). */
  @Delete("script/audio")
  async clearScriptAudio(@Query("projectId") projectId?: string): Promise<unknown> {
    await this.db.run(
      `UPDATE tts_script_drafts
          SET audio_upload_id = NULL, audio_url = NULL, audio_voice_id = NULL,
              audio_duration_sec = NULL, audio_chars = NULL, audio_job_id = NULL,
              audio_updated_at = NULL
        WHERE project_id = ?`,
      [scriptDraftKey(projectId)],
    );
    return { ok: true };
  }

  private draftAudioView(row?: ScriptDraftRow): unknown {
    const url = String(row?.audio_url ?? "").trim();
    const uploadId = String(row?.audio_upload_id ?? "").trim();
    if (!url && !uploadId) return null;
    const duration = row?.audio_duration_sec;
    const chars = row?.audio_chars;
    return {
      uploadId: uploadId || null,
      url,
      voiceId: row?.audio_voice_id ?? null,
      durationSec: duration == null ? null : Number(duration),
      chars: chars == null ? null : Number(chars),
      jobId: row?.audio_job_id ?? null,
      updatedAt: String(row?.audio_updated_at ?? ""),
    };
  }

  /**
   * Upsert the audio link. Only the newest audio wins (`audio_updated_at`),
   * so an older job finishing late cannot overwrite a newer one.
   */
  private async attachDraftAudio(
    projectId: string,
    audio: ScriptAudioBody,
    timestamp?: string,
  ): Promise<unknown> {
    const uploadId = String(audio.uploadId ?? "").trim() || null;
    let url = String(audio.url ?? "").trim();
    if (!url && uploadId) {
      const upload = await this.storage.get(uploadId);
      url = `/api/files/uploads/${encodeURIComponent(path.basename(upload.path))}`;
    }
    if (!url) throw new BadRequestException("uploadId 或 url 不能为空");
    const durationSec =
      typeof audio.durationSec === "number" && Number.isFinite(audio.durationSec) ? audio.durationSec : null;
    const chars =
      typeof audio.chars === "number" && Number.isFinite(audio.chars) ? Math.round(audio.chars) : null;
    const voiceId = String(audio.voiceId ?? "").trim() || null;
    const jobId = String(audio.jobId ?? "").trim() || null;
    const updatedAt = timestamp || this.db.now();
    await this.db.run(
      `INSERT INTO tts_script_drafts
         (project_id, script, doc_name, doc_source, audio_upload_id, audio_url,
          audio_voice_id, audio_duration_sec, audio_chars, audio_job_id, audio_updated_at, updated_at)
       VALUES (?, '', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         audio_upload_id = COALESCE(excluded.audio_upload_id, tts_script_drafts.audio_upload_id),
         audio_url = COALESCE(excluded.audio_url, tts_script_drafts.audio_url),
         audio_voice_id = COALESCE(excluded.audio_voice_id, tts_script_drafts.audio_voice_id),
         audio_duration_sec = COALESCE(excluded.audio_duration_sec, tts_script_drafts.audio_duration_sec),
         audio_chars = COALESCE(excluded.audio_chars, tts_script_drafts.audio_chars),
         audio_job_id = COALESCE(excluded.audio_job_id, tts_script_drafts.audio_job_id),
         audio_updated_at = excluded.audio_updated_at
       WHERE tts_script_drafts.audio_updated_at IS NULL
          OR excluded.audio_updated_at >= tts_script_drafts.audio_updated_at`,
      [projectId, uploadId, url, voiceId, durationSec, chars, jobId, updatedAt, updatedAt],
    );
    return { uploadId, url, voiceId, durationSec, chars, jobId, updatedAt };
  }

  private async resumeOralizeJobs(): Promise<void> {
    const jobs = this.generationJobs.listClaimable
      ? await this.generationJobs.listClaimable<ScriptBody>(ORALIZE_JOB_KIND)
      : await this.generationJobs.listRecoverable<ScriptBody>(ORALIZE_JOB_KIND);
    for (const job of jobs) {
      if (!job.input) continue;
      let claimedId = job.id;
      const canClaim = typeof this.generationJobs.claim === "function" && typeof this.generationJobs.updateClaimed === "function";
      if (canClaim) {
        const got = await this.generationJobs.claim!(job.id, this.oralizeOwner, this.oralizeLeaseMs);
        if (!got) continue;
        claimedId = got.id;
        await this.generationJobs.updateClaimed!(job.id, this.oralizeOwner, {
          status: "running",
          stage: "服务重启后继续执行",
          error: "",
        });
      } else {
        await this.generationJobs.update(job.id, { status: "queued", stage: "服务重启后继续执行", error: "" });
      }
      // Defer: the LLM client is ready, but do not block Nest startup.
      setTimeout(() => {
        void this.runOralizeJob(claimedId, job.input!, canClaim).catch((err) => {
          void (canClaim
            ? this.generationJobs.updateClaimed!(claimedId, this.oralizeOwner, {
                status: "failed",
                stage: "失败",
                error: String((err as Error)?.message ?? err),
              })
            : this.generationJobs.update(claimedId, {
                status: "failed",
                stage: "失败",
                error: String((err as Error)?.message ?? err),
              }));
        });
      }, 0);
    }
  }

  private async runOralizeJob(jobId: string, body: ScriptBody, alreadyClaimed = false): Promise<unknown> {
    const canClaim = typeof this.generationJobs.claim === "function" && typeof this.generationJobs.updateClaimed === "function";
    const existing = await this.generationJobs.get(jobId);
    if (existing?.output) {
      await this.generationJobs.update(jobId, { status: "done", stage: "完成", progress: 1 });
      await this.persistOralizeDraft(jobId, body, existing.output);
      return existing.output;
    }
    if (existing?.status === "cancelled") return null;
    if (canClaim) {
      const claimed = alreadyClaimed ? existing : await this.generationJobs.claim!(jobId, this.oralizeOwner, this.oralizeLeaseMs);
      if (!claimed) return null;
      this.startOralizeHeartbeat(jobId);
      await this.generationJobs.updateClaimed!(jobId, this.oralizeOwner, {
        status: "running",
        stage: "生成口播稿",
        progress: 0.05,
        error: "",
      });
    } else {
      await this.generationJobs.update(jobId, { status: "running", stage: "生成口播稿", progress: 0.05, error: "" });
    }
    const patch = async (p: { status?: GenerationJobStatus; stage?: string; progress?: number; state?: OralizeCheckpoint; output?: unknown; error?: string }) => {
      if (canClaim) return await this.generationJobs.updateClaimed!(jobId, this.oralizeOwner, p);
      return await this.generationJobs.update(jobId, p);
    };
    const isCancelled = async (): Promise<boolean> => {
      const row = await this.generationJobs.get(jobId);
      return row?.status === "cancelled";
    };
    try {
      const output = await this.generateOralScript(
        body,
        (progress, stage) => {
          void (async () => {
            if (await isCancelled()) return;
            await patch({
              status: "running",
              stage: stage ?? "生成口播稿",
              progress: Math.max(0.05, Math.min(0.98, progress)),
            });
          })().catch(() => undefined);
        },
        isCancelled,
        existing?.state as OralizeCheckpoint | undefined,
        async (state) => {
          if (await isCancelled()) return;
          await patch({ state });
        },
      );
      // A user-cancelled job keeps its cancelled status and does not overwrite
      // the saved draft.
      if (await isCancelled()) return output;
      await patch({ status: "done", stage: "完成", progress: 1, output });
      await this.persistOralizeDraft(jobId, body, output);
      return output;
    } catch (err) {
      if (await isCancelled()) return existing?.output ?? null;
      await patch({
        status: "failed",
        stage: "失败",
        error: String((err as Error)?.message ?? err),
      });
      throw err;
    } finally {
      this.stopOralizeHeartbeat(jobId);
    }
  }

  private startOralizeHeartbeat(jobId: string): void {
    this.stopOralizeHeartbeat(jobId);
    if (!this.generationJobs.renewLease) return;
    const timer = setInterval(() => {
      void this.generationJobs.renewLease!(jobId, this.oralizeOwner, this.oralizeLeaseMs).catch(() => undefined);
    }, Math.max(10_000, Math.floor(this.oralizeLeaseMs / 3)));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.oralizeHeartbeats.set(jobId, timer);
  }

  private stopOralizeHeartbeat(jobId: string): void {
    const timer = this.oralizeHeartbeats.get(jobId);
    if (timer) clearInterval(timer);
    this.oralizeHeartbeats.delete(jobId);
  }

  /**
   * Persist the generated script into the project's draft so a refreshed page
   * can restore it even if the original HTTP response was lost.
   */
  private async persistOralizeDraft(jobId: string, body: ScriptBody, output: unknown): Promise<void> {
    const projectId = String(body?.projectId ?? "").trim();
    if (!projectId) return;
    const script = String((output as { script?: unknown })?.script ?? "");
    if (!script) return;
    const key = scriptDraftKey(projectId);
    const job = await this.generationJobs.get(jobId);
    const jobCreatedAt = job?.createdAt ? Date.parse(String(job.createdAt)) : NaN;
    const row = await this.db.get<ScriptDraftRow>(
      "SELECT script, doc_name, doc_source, updated_at FROM tts_script_drafts WHERE project_id = ?",
      [key],
    );
    const draftUpdatedAt = row?.updated_at ? Date.parse(String(row.updated_at)) : NaN;
    const existingScript = String(row?.script ?? "");
    // Do not clobber a script the user edited after this generation started.
    if (existingScript && Number.isFinite(draftUpdatedAt) && Number.isFinite(jobCreatedAt) && draftUpdatedAt > jobCreatedAt + 1000) {
      return;
    }
    const now = this.db.now();
    const docName = (body as any)?.docName ?? row?.doc_name ?? null;
    const docSource = String(body?.markdown ?? body?.text ?? "") || row?.doc_source || null;
    await this.db.run(
      `INSERT INTO tts_script_drafts (project_id, script, doc_name, doc_source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         script = excluded.script,
         doc_name = COALESCE(excluded.doc_name, tts_script_drafts.doc_name),
         doc_source = COALESCE(excluded.doc_source, tts_script_drafts.doc_source),
         updated_at = excluded.updated_at`,
      [key, script, docName, docSource, now],
    );
    if (existingScript !== script) {
      await this.snapshotDraftVersion(key, script, docName, docSource, now);
    }
  }

  private async generateOralScript(
    body: ScriptBody,
    onProgress?: (progress: number, stage?: string) => void,
    shouldStop?: () => Promise<boolean>,
    checkpoint?: OralizeCheckpoint,
    saveCheckpoint?: (state: OralizeCheckpoint) => Promise<void>,
  ): Promise<unknown> {
    const markdown = String(body?.markdown ?? body?.text ?? "").trim();
    if (!markdown) throw new BadRequestException("markdown 不能为空");
    if (!hasOpencodeCredentials(this.llm)) {
      throw new BadRequestException("未配置可用的大模型（OpenCode），无法生成口播稿");
    }
    const minChars = normalizeMinChars(body.minChars);
    const sections = splitMarkdownSections(
      markdown,
      oralizeSectionMaxChars(markdown, minChars, ORALIZE_SECTION_TARGET_CHARS),
    );
    if (!sections.length) throw new BadRequestException("文档没有可朗读的内容");
    const workflowSkills = resolveWorkflowSkills({
      workflow: "tts",
      skills: body.skills,
      text: markdown,
    }).skills;
    const workflowContract = resolveWorkflowContractText("tts");
    const targets = sectionTargets(sections.map((section) => section.length), minChars);
    // A long target is split into many sections: run more of them at once,
    // otherwise 25k chars needs several serial expansion rounds.
    const defaultConcurrency = minChars >= 10_000 ? 5 : 3;
    const concurrency = Math.max(
      1,
      Math.min(6, Math.round(Number(body.concurrency) || defaultConcurrency)),
    );

    const startedAt = Date.now();
    const budgetLeft = (): number => ORALIZE_BUDGET_MS - (Date.now() - startedAt);
    let fallbackSections = 0;
    const savedInitial = checkpoint?.initialParts?.length === sections.length
      ? [...checkpoint.initialParts]
      : Array<string | null>(sections.length).fill(null);
    let finishedSections = savedInitial.filter((part) => part !== null).length;
    let checkpointWrite = Promise.resolve();
    const persist = (state: OralizeCheckpoint): void => {
      if (!saveCheckpoint) return;
      checkpointWrite = checkpointWrite.then(() => saveCheckpoint(state)).catch(() => undefined);
    };
    const reportSectionDone = (value: string, index: number): string => {
      savedInitial[index] = value;
      finishedSections += 1;
      persist({ version: 1, phase: "initial", initialParts: [...savedInitial] });
      onProgress?.(
        0.05 + 0.2 * (finishedSections / sections.length),
        `生成口播稿（初稿 ${finishedSections}/${sections.length} 段）`,
      );
      return value;
    };
    let parts: string[];
    if (checkpoint?.phase === "expansion" && checkpoint.script) {
      parts = [];
    } else {
      parts = await mapPool(sections, concurrency, async (section, index) => {
        const saved = savedInitial[index];
        if (saved !== null) return saved;
      try {
        if (shouldStop && (await shouldStop())) {
          // Leave cancelled sections uncheckpointed so a later resume retries
          // them instead of treating raw source text as a completed rewrite.
          return toSpokenNarration(section);
        }
        if (budgetLeft() < 30_000) {
          fallbackSections += 1;
          return reportSectionDone(toSpokenNarration(section), index);
        }
        const result = await this.complete({
          model: "",
          maxTokens: ORALIZE_MAX_TOKENS,
          reasoningEffort: "low",
          timeoutMs: Math.min(SCRIPT_TIMEOUT_MS, Math.max(30_000, budgetLeft())),
          messages: buildOralizeMessages({
            section,
            index,
            total: sections.length,
            // Keep one request inside the model output limit; the expansion
            // passes below take care of the remaining length.
            targetChars: Math.min(targets[index], ORALIZE_SECTION_TARGET_CHARS),
            style: body.style,
            skills: workflowSkills,
            contract: workflowContract,
          }),
        });
        const content = String(result.content ?? "").trim();
        if (!content) {
          // A free model can answer with nothing (reasoning-only, filtered or
          // truncated). Keep the document flowing with the source text
          // instead of turning the whole script empty.
          fallbackSections += 1;
          return reportSectionDone(toSpokenNarration(section), index);
        }
        return reportSectionDone(content, index);
      } catch (err) {
        // One bad section must not lose the whole document.
        fallbackSections += 1;
        console.warn(
          `[tts] oralize section ${index + 1}/${sections.length} failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`,
        );
        return reportSectionDone(toSpokenNarration(section), index);
      }
      });
      await checkpointWrite;
    }

    let script = checkpoint?.phase === "expansion" && checkpoint.script
      ? checkpoint.script
      : mergeOralScript(parts);
    if (!script) throw new BadRequestException("大模型没有返回口播稿，请重试");
    onProgress?.(0.25, "生成口播稿（初稿完成）");
    const checkpointPass = Number(checkpoint?.expansionPasses ?? 0);
    const hasPartialExpansion = checkpoint?.phase === "expansion" &&
      Array.isArray(checkpoint.expansionParts);
    let passes = checkpoint?.phase === "expansion"
      ? Math.max(0, checkpointPass - (hasPartialExpansion ? 1 : 0))
      : 0;
    let stoppedEarly = "";
    const MAX_PASSES = 10;
    while (spokenCharCount(script) < minChars && passes < MAX_PASSES) {
      if (budgetLeft() < 60_000) {
        stoppedEarly = "已到时间上限，提前结束扩写";
        break;
      }
      if (shouldStop && (await shouldStop())) {
        stoppedEarly = "已取消";
        break;
      }
      passes += 1;
      const before = spokenCharCount(script);
      const slices = splitScriptSlices(script);
      if (!slices.length) break;
      const savedExpansion = checkpoint?.phase === "expansion" &&
        Number(checkpoint.expansionPasses ?? 0) === passes &&
        checkpoint.expansionParts?.length === slices.length
        ? [...checkpoint.expansionParts]
        : Array<string | null>(slices.length).fill(null);
      persist({
        version: 1,
        phase: "expansion",
        script,
        expansionPasses: passes,
        expansionParts: [...savedExpansion],
      });
      await checkpointWrite;
      const gap = minChars - before;
      const share = Math.ceil(gap / slices.length);
      let finishedSlices = 0;
      const reportSliceDone = (value: string): string => {
        finishedSlices += 1;
        onProgress?.(
          0.25 + 0.65 * ((passes - 1 + finishedSlices / slices.length) / MAX_PASSES),
          `生成口播稿（扩写第 ${passes} 轮 ${finishedSlices}/${slices.length} 段）`,
        );
        return value;
      };
      const expanded = await mapPool(slices, concurrency, async (slice, index) => {
        if (savedExpansion[index] !== null) return savedExpansion[index]!;
        const target = Math.min(
          Math.round(slice.length * 2 + 400),
          slice.length + share + 500,
          ORALIZE_SECTION_TARGET_CHARS * 2,
        );
        try {
          if (shouldStop && (await shouldStop())) {
            return slice;
          }
          if (budgetLeft() < 60_000) {
            savedExpansion[index] = slice;
            persist({ version: 1, phase: "expansion", script, expansionPasses: passes, expansionParts: [...savedExpansion] });
            return reportSliceDone(slice);
          }
          const result = await this.complete({
            model: "",
            maxTokens: ORALIZE_MAX_TOKENS,
            reasoningEffort: "low",
            timeoutMs: Math.min(SCRIPT_TIMEOUT_MS, Math.max(30_000, budgetLeft())),
            messages: buildExpandMessages({ script: slice, targetChars: target, style: body.style, skills: workflowSkills, contract: workflowContract }),
          });
          // Never let an expansion pass shrink the script.
          const content = String(result.content ?? "").trim();
          const value = content.length >= slice.length ? content : slice;
          savedExpansion[index] = value;
          persist({ version: 1, phase: "expansion", script, expansionPasses: passes, expansionParts: [...savedExpansion] });
          return reportSliceDone(value);
        } catch (err) {
          fallbackSections += 1;
          console.warn(`[tts] oralize expansion failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
          savedExpansion[index] = slice;
          persist({ version: 1, phase: "expansion", script, expansionPasses: passes, expansionParts: [...savedExpansion] });
          return reportSliceDone(slice);
        }
      });
      await checkpointWrite;
      script = mergeOralScript(expanded);
      checkpoint = { version: 1, phase: "expansion", script, expansionPasses: passes };
      persist(checkpoint);
      await checkpointWrite;
      onProgress?.(
        0.25 + 0.65 * (passes / MAX_PASSES),
        `生成口播稿（扩写第 ${passes} 轮 · ${spokenCharCount(script)} 字）`,
      );
      // A pass that produced no growth means the model is failing or refusing
      // to expand; repeating it nine more times only burns hours.
      if (spokenCharCount(script) <= before + 50) {
        stoppedEarly = "扩写没有进展，提前结束";
        break;
      }
    }
    // "Around 25k": allow a 20% overshoot, then trim only at a paragraph
    // boundary that still leaves a complete article (never mid-list/section).
    script = trimScriptTo(script, Math.round(minChars * 1.2), { minChars });
    onProgress?.(0.92, `生成口播稿（已生成 ${spokenCharCount(script)} 字）`);

    const chars = spokenCharCount(script);
    const notes: string[] = [];
    if (fallbackSections > 0) notes.push(`${fallbackSections} 个段落大模型生成失败，已用原文兜底`);
    if (stoppedEarly) notes.push(stoppedEarly);
    if (chars < minChars) notes.push(`当前 ${chars} 字，未达到 ${minChars} 字`);
    return {
      script,
      chars,
      minChars,
      meetsMinimum: chars >= minChars,
      sections: sections.length,
      expansionPasses: passes,
      fallbackSections,
      warning: notes.length ? notes.join("；") : undefined,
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
  /** @deprecated 兼容路由，请改用 `POST /api/tts/synthesize`。 */
  @Post("speak")
  async speak(@Body() body: SpeakBody, @Res({ passthrough: true }) res: Response): Promise<unknown> {
    markLegacy(res, "/api/tts/synthesize");
    return this.synthesizeSpeech(body);
  }

  /** @deprecated 兼容路由，请改用 `POST /api/tts/synthesize`。 */
  @Post("voiceover")
  async voiceover(@Body() body: SpeakBody, @Res({ passthrough: true }) res: Response): Promise<unknown> {
    markLegacy(res, "/api/tts/synthesize");
    return this.synthesizeSpeech(body);
  }

  /** @deprecated 兼容路由，请改用 `POST /api/tts/jobs`。 */
  @Post("voiceover/jobs")
  async createVoiceoverJob(
    @Body() body: SpeakBody,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ id: string; chars: number }> {
    markLegacy(res, "/api/tts/jobs");
    return this.createJob(body);
  }

  /**
   * Long-running speech job. A 25k-character script takes hours on CPU, far
   * beyond a reliable HTTP request; the job keeps running while the page
   * navigates and is polled through GET /tts/jobs/:id.
   */
  @Post("jobs")
  async createJob(@Body() body: SpeakBody): Promise<{ id: string; chars: number; warnings: string[] }> {
    const text = normalizeSpeakText(body);
    if (!text) throw new BadRequestException("text/markdown 不能为空");
    const warnings = collectIntegrityWarnings(body);
    const id = crypto.randomUUID();
    this.jobs.set(id, {
      id,
      status: "queued",
      chars: text.length,
      createdAt: Date.now(),
      projectId: String(body?.projectId ?? "").trim() || undefined,
      segmentId: safeTtsIdentity(body.segmentId),
      sourceRevision: safeTtsIdentity(body.sourceRevision),
      takeId: safeTtsIdentity(body.takeId),
      warnings,
      input: {
        ...body,
        text,
        markdown: undefined,
        segmentId: safeTtsIdentity(body.segmentId),
        sourceRevision: safeTtsIdentity(body.sourceRevision),
        takeId: safeTtsIdentity(body.takeId),
      },
    });
    this.pruneJobs();
    await this.persistJobs();
    // One job at a time: the local TTS service serializes generation anyway.
    this.enqueue(id);
    return { id, chars: text.length, warnings };
  }

  /** All known jobs (newest first) so a restored page can see background work. */
  @Get("jobs")
  listJobs(): unknown {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 20)
      .map((job) => this.jobView(job));
  }

  @Get("jobs/:id")
  job(@Param("id") id: string): unknown {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException("配音任务不存在或已过期");
    return this.jobView(job);
  }

  @Post("jobs/:id/review")
  async reviewJob(
    @Param("id") id: string,
    @Body() body: { projectId?: string; reviewStatus?: TtsReviewStatus; reviewNote?: unknown },
  ): Promise<unknown> {
    const job = await this.getJobRecord(id);
    if (!job) throw new NotFoundException("配音任务不存在或已过期");
    const projectId = String(body?.projectId ?? "").trim();
    if (!projectId) throw new BadRequestException("projectId 为必填项");
    if (job.projectId !== projectId) {
      throw new BadRequestException("配音任务不属于当前项目");
    }
    if (job.status !== "done") {
      throw new BadRequestException(`只有已完成的分段任务可以审核（当前状态：${job.status}）`);
    }
    const reviewStatus = body?.reviewStatus;
    if (reviewStatus !== "pending" && reviewStatus !== "accepted" && reviewStatus !== "rejected") {
      throw new BadRequestException("审核状态无效");
    }
    if (body.reviewNote !== undefined && typeof body.reviewNote !== "string") {
      throw new BadRequestException("审核备注必须是文本");
    }
    const reviewNote = typeof body.reviewNote === "string" ? body.reviewNote.trim() : "";
    if (reviewNote.length > 500) throw new BadRequestException("审核备注不能超过 500 个字符");

    job.reviewStatus = reviewStatus;
    job.reviewedAt = reviewStatus === "pending" ? undefined : Date.now();
    job.reviewNote = reviewNote || undefined;
    await this.persistJobs();
    return this.jobView(job);
  }

  /**
   * Explicitly merge reviewed, completed segment jobs into one downloadable
   * MP3. This endpoint deliberately does not attach the result to a project
   * timeline or publish it.
   */
  @Post("script/segments/merge")
  async mergeReviewedSegments(
    @Body() body: { projectId?: string; jobIds?: string[] },
  ): Promise<{ url: string; uploadId: string; durationSec: number; filename: string }> {
    const projectId = String(body?.projectId ?? "").trim();
    const ids = Array.isArray(body?.jobIds) ? body.jobIds.map((id) => String(id).trim()) : [];
    if (!projectId || ids.length < 1 || ids.length > 200 || ids.some((id) => !id)) {
      throw new BadRequestException("projectId 和 1–200 个分段任务 id 为必填项");
    }
    const files: string[] = [];
    const missingSegments: number[] = [];
    for (let position = 0; position < ids.length; position += 1) {
      const id = ids[position];
      const job = await this.getJobRecord(id);
      if (!job || job.status !== "done" || (!job.uploadId && !job.audioPath && !job.url)) {
        throw new BadRequestException("所有分段必须先完成配音后才能合并");
      }
      if (job.projectId !== projectId) {
        throw new BadRequestException("分段任务不属于当前工作区");
      }
      const audio = await this.resolveJobAudioFile(job);
      if (!audio) {
        missingSegments.push(position + 1);
        continue;
      }
      files.push(audio.path);
    }
    if (missingSegments.length > 0) {
      throw new BadRequestException(
        `第 ${missingSegments.join("、")} 段配音音频文件已丢失，请对该段点击「按这段文字重新生成语音」后再导出 MP3。`,
      );
    }

    const dir = this.storage.uploadDir();
    this.storage.ensureDir(dir);
    const id = crypto.randomUUID();
    const listPath = path.join(dir, `${id}-segments.txt`);
    const outputPath = path.join(dir, `${id}.mp3`);
    const quoteConcatPath = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(listPath, files.map((file) => `file ${quoteConcatPath(file)}`).join("\n"), "utf8");
    try {
      await run(
        ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", outputPath],
        { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 },
      );
      if (!fs.existsSync(outputPath)) throw new Error("FFmpeg 未生成合并音频");
      const durationSec = await probeVideoDurationUse(process.env.FFPROBE_PATH || "ffprobe", outputPath);
      const upload = await this.storage.register(outputPath, path.basename(outputPath), "tts", fs.statSync(outputPath).size);
      return {
        url: `/api/files/uploads/${encodeURIComponent(path.basename(outputPath))}`,
        uploadId: upload.id,
        durationSec,
        filename: path.basename(outputPath),
      };
    } catch (err) {
      fs.rmSync(outputPath, { force: true });
      throw new BadRequestException(`合并分段音频失败：${String((err as Error)?.message ?? err)}`);
    } finally {
      fs.rmSync(listPath, { force: true });
    }
  }

  /**
   * Map completed, reviewed segment jobs to their downloadable audio, in
   * script order, so the client can import each take as a media asset and
   * place it on an audio (voiceover) track at sequential positions.
   *
   * The project timeline itself stays client-owned; this endpoint only
   * validates the jobs and returns stable references (url + uploadId +
   * durationSec) for the takes. Regenerated segments swap their jobId and
   * call this again; the client replaces the clip's media asset in place.
   */
  @Post("script/segments/timeline")
  async reviewedSegmentsTimeline(
    @Body() body: { projectId?: string; jobIds?: string[] },
  ): Promise<{
    segments: Array<{
      jobId: string;
      url: string;
      uploadId: string;
      durationSec: number;
      filename: string;
    }>;
    skipped: Array<{ jobId: string; reason: string }>;
  }> {
    const projectId = String(body?.projectId ?? "").trim();
    const ids = Array.isArray(body?.jobIds) ? body.jobIds.map((id) => String(id).trim()) : [];
    if (!projectId || ids.length < 1 || ids.length > 200 || ids.some((id) => !id)) {
      throw new BadRequestException("projectId 和 1–200 个分段任务 id 为必填项");
    }
    const segments: Array<{
      jobId: string;
      url: string;
      uploadId: string;
      durationSec: number;
      filename: string;
    }> = [];
    // 单个分段缺失/未完成/文件丢失不应阻断其他可用分段的插入。
    const skipped: Array<{ jobId: string; reason: string }> = [];
    for (const id of ids) {
      const job = await this.getJobRecord(id);
      if (!job || job.status !== "done" || (!job.uploadId && !job.audioPath && !job.url)) {
        skipped.push({ jobId: id, reason: "分段配音任务不存在或尚未完成" });
        continue;
      }
      if (job.projectId !== projectId) {
        skipped.push({ jobId: id, reason: "分段任务不属于当前工作区" });
        continue;
      }
      const audio = await this.resolveJobAudioFile(job);
      if (!audio) {
        skipped.push({ jobId: id, reason: "分段音频文件不存在或已被清理，请重新生成该段" });
        continue;
      }
      segments.push({
        jobId: id,
        url: `/api/files/uploads/${encodeURIComponent(path.basename(audio.path))}`,
        uploadId: audio.id,
        durationSec: job.durationSec ?? 0,
        filename: path.basename(audio.path),
      });
    }
    return { segments, skipped };
  }

  /** Per-segment audit trail persisted in PostgreSQL (quality metrics, status). */
  @Get("jobs/:id/segments")
  async jobSegments(@Param("id") id: string): Promise<unknown> {
    if (!this.jobs.has(id)) throw new NotFoundException("配音任务不存在或已过期");
    const ledger = new TtsSegmentLedgerStore(this.db);
    return { summary: await ledger.summary(id), segments: await ledger.list(id) };
  }

  /**
   * Re-run a failed/cancelled job from its retained text; validated chunks are
   * reused from the cache. Optional `{ fromPosition }` / `{ segmentKey }`
   * invalidates those segments (and later ones for fromPosition) so the retry
   * starts at the failed segment instead of only reusing everything.
   */
  @Post("jobs/:id/retry")
  async retryJob(
    @Param("id") id: string,
    @Body() body?: { fromPosition?: number; segmentKey?: string },
  ): Promise<unknown> {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException("配音任务不存在或已过期");
    if (job.status === "queued" || job.status === "running") return this.jobView(job);
    if (!job.input) {
      throw new BadRequestException(
        "该任务没有保留原始文本，无法重试；请重新提交文本（已完成的分段会从缓存复用，不会从头生成）",
      );
    }
    const fromPosition = Number(body?.fromPosition);
    const segmentKey = String(body?.segmentKey ?? "").trim();
    if ((Number.isFinite(fromPosition) && fromPosition >= 0) || segmentKey) {
      try {
        const ledger = new TtsSegmentLedgerStore(this.db);
        const segments = await ledger.list(id);
        const targets = segments.filter((segment) =>
          (Number.isFinite(fromPosition) && fromPosition >= 0 && segment.position >= fromPosition) ||
          (segmentKey !== "" && segment.key === segmentKey),
        );
        for (const segment of targets) {
          if (segment.cacheKey) {
            await this.db.run("DELETE FROM tts_chunk_cache WHERE key = ?", [segment.cacheKey]);
          }
          await ledger.reset(id, segment.key, "从失败分段重试");
        }
      } catch (err) {
        console.warn(`[tts] 重置失败分段缓存失败: ${String((err as Error)?.message ?? err)}`);
      }
    }
    job.status = "queued";
    job.error = undefined;
    job.startedAt = undefined;
    job.finishedAt = undefined;
    job.progress = 0;
    job.chunkDone = undefined;
    job.chunkTotal = undefined;
    job.attempts = 0;
    await this.persistJobs();
    this.enqueue(id);
    return this.jobView(job);
  }

  /**
   * Stop a queued/running job. The in-flight segment is aborted; every
   * finished, validated segment stays in the PostgreSQL cache, so POST
   * /tts/jobs/:id/retry resumes without re-synthesizing them.
   */
  @Post("jobs/:id/cancel")
  async cancelJob(@Param("id") id: string): Promise<unknown> {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException("配音任务不存在或已过期");
    if (job.status === "done" || job.status === "failed" || job.status === "cancelled") {
      return this.jobView(job);
    }
    this.aborts.get(id)?.abort();
    job.status = "cancelled";
    job.error = undefined;
    job.finishedAt = Date.now();
    await this.persistJobs();
    return this.jobView(job);
  }

  private jobView(job: TtsJobRecord): unknown {
    const started = job.startedAt ?? job.createdAt;
    const elapsedSec = Math.round(((job.finishedAt ?? Date.now()) - started) / 1000);
    const progress = job.status === "done" ? 1 : (job.progress ?? 0);
    const etaSec =
      job.status === "running" && progress > 0.02 && progress < 1
        ? Math.round((elapsedSec * (1 - progress)) / progress)
        : undefined;
    const endpoint = String(process.env.INDEXTTS2_URL || process.env.INDEXTTS2_FALLBACK_URL || "http://127.0.0.1:8787")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      id: job.id,
      status: job.status,
      chars: job.chars,
      progress,
      chunkDone: job.chunkDone,
      chunkTotal: job.chunkTotal,
      elapsedSec,
      etaSec,
      durationSec: job.durationSec,
      url: job.url,
      uploadId: job.uploadId,
      error: job.error,
      warnings: job.warnings ?? (job.input ? collectIntegrityWarnings(job.input) : []),
      cues: job.cues ?? [],
      voiceId: job.voiceId,
      segmentId: job.segmentId ?? job.input?.segmentId,
      sourceRevision: job.sourceRevision ?? job.input?.sourceRevision,
      takeId: job.takeId ?? job.input?.takeId,
      reviewStatus: job.reviewStatus ?? "pending",
      reviewedAt: job.reviewedAt,
      reviewNote: job.reviewNote,
      attempts: job.attempts ?? 0,
      retryable: (job.status === "failed" || job.status === "cancelled") && Boolean(job.input),
      cancellable: job.status === "queued" || job.status === "running",
      endpoints: endpoint,
      lastEndpoint: job.lastEndpoint,
      endpointsHit: job.endpointsHit ?? [],
      createdAt: job.createdAt,
      updatedAt: job.finishedAt ?? job.startedAt ?? job.createdAt,
    };
  }

  private readonly jobs = new Map<string, TtsJobRecord>();
  /** Abort handles for running jobs (user cancel). */
  private readonly aborts = new Map<string, AbortController>();
  private queue: Promise<void> = Promise.resolve();

  private async getJobRecord(id: string): Promise<TtsJobRecord | undefined> {
    const inMemory = this.jobs.get(id);
    if (inMemory) return inMemory;
    try {
      const row = await this.db.get<{ record?: string }>("SELECT record FROM tts_jobs WHERE id = ?", [id]);
      if (!row?.record) return undefined;
      const job = JSON.parse(String(row.record)) as TtsJobRecord;
      if (!job?.id) return undefined;
      // Keep only valid records; do not enqueue recovered review-only lookups.
      this.jobs.set(job.id, job);
      return job;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve a completed job's audio file on disk.
   * The uploads registry row can disappear (e.g. an interrupted draft cleanup)
   * while the physical file, or the job's own `audioPath`/`url`, still exists.
   * In that case re-register the file so merge/timeline keep working instead of
   * failing with "upload ... not found". Returns null when no usable file is
   * found under the uploads directory.
   */
  private async resolveJobAudioFile(job: TtsJobRecord): Promise<{ id: string; path: string } | null> {
    const uploadRoot = path.resolve(this.storage.uploadDir() + path.sep);
    const usable = (candidate: string | undefined): string | null => {
      if (!candidate) return null;
      const resolved = path.resolve(candidate);
      if (!resolved.startsWith(uploadRoot) || !fs.existsSync(resolved)) return null;
      try {
        return fs.statSync(resolved).isFile() ? resolved : null;
      } catch {
        return null;
      }
    };
    if (job.uploadId) {
      try {
        const upload = await this.storage.get(job.uploadId);
        const resolved = usable(upload.path);
        if (resolved) return { id: upload.id, path: resolved };
      } catch {
        // Missing registry row: fall through to path-based recovery.
      }
    }
    const candidates: Array<string | undefined> = [];
    if (job.audioPath) {
      const fromDataDir = this.storage.resolveDataPath(job.audioPath);
      candidates.push(fromDataDir ?? undefined);
    }
    if (job.url && job.url.startsWith("/api/files/")) {
      const rel = decodeURIComponent(job.url.slice("/api/files/".length).split("?")[0]);
      candidates.push(this.storage.resolveDataPath(rel) ?? undefined);
    }
    for (const candidate of candidates) {
      const resolved = usable(candidate);
      if (!resolved) continue;
      try {
        const row = await this.storage.register(
          resolved,
          path.basename(resolved),
          "tts",
          fs.statSync(resolved).size,
        );
        job.uploadId = row.id;
        job.url = `/api/files/uploads/${encodeURIComponent(path.basename(resolved))}`;
        await this.persistJobs();
        return { id: row.id, path: resolved };
      } catch {
        // Registration is a convenience; the file is still usable for this request.
        return { id: job.uploadId ?? "", path: resolved };
      }
    }
    return null;
  }

  private enqueue(id: string): void {
    this.queue = this.queue.then(() => this.runJob(id)).catch(() => undefined);
  }

  private async restoreJobs(): Promise<void> {
    try {
      const rows = await this.db.query<{ record?: string }>("SELECT record FROM tts_jobs ORDER BY created_at ASC");
      for (const row of rows) {
        if (!row.record) continue;
        const job = JSON.parse(String(row.record)) as TtsJobRecord;
        if (!job?.id) continue;
        if (job.status === "running") {
          // The process died mid-job: requeue instead of leaving a zombie.
          if (!job.input) continue;
          job.status = "queued";
          job.startedAt = undefined;
          job.finishedAt = undefined;
          job.error = undefined;
        } else if (
          job.status === "failed" &&
          job.input &&
          (job.consecutiveAutoResumes ?? job.attempts ?? 0) < MAX_TTS_AUTO_RESUME &&
          isTransientTtsError(job.error ?? "")
        ) {
          // Sleep/wake or a TTS container restart can surface as a failed
          // request. The chunk cache keeps completed work, so resume instead
          // of making the user press retry.
          job.status = "queued";
          job.consecutiveAutoResumes ??= job.attempts ?? 0;
          job.startedAt = undefined;
          job.finishedAt = undefined;
        }
        if (job.status === "queued" && !job.input) continue;
        if (job.status === "queued" && job.input) {
          // Reconcile the segment ledger with the durable chunk cache before
          // resuming: a crash between cache.put and ledger.done (or a pruned
          // cache entry) must not cause a double synthesis or a skipped segment.
          try {
            const report = await reconcileTtsLedger(
              new TtsSegmentLedgerStore(this.db),
              new TtsChunkCacheStore(this.db),
              job.id,
            );
            if (report.recovered || report.reset || report.relinked) {
              console.log(
                `[tts] 任务 ${job.id.slice(0, 8)} 分段对账: 恢复 ${report.recovered} / 重置 ${report.reset} / 重链 ${report.relinked}`,
              );
            }
          } catch (err) {
            console.warn(`[tts] 分段对账失败（继续续跑）: ${String((err as Error)?.message ?? err)}`);
          }
        }
        this.jobs.set(job.id, job);
      }
      this.pruneJobs();
      // Defer the queue kick-off to a macrotask: the TTS adapters are
      // registered in TtsModule.onModuleInit, which may run after this hook.
      const pending = [...this.jobs.values()].filter((job) => job.status === "queued").map((job) => job.id);
      if (pending.length) setTimeout(() => pending.forEach((id) => this.enqueue(id)), 0);
      await this.persistJobs();
    } catch (err) {
      console.warn(`[tts] 恢复配音任务失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  /**
   * Persist job state to PostgreSQL so a restart can restore in-flight work.
   * The whole job record is stored as JSON; status/updated_at are duplicated
   * as columns so the table stays inspectable and prunable.
   */
  private async persistJobs(): Promise<void> {
    try {
      const now = this.db.now();
      await this.db.transaction(async (tx) => {
        for (const job of this.jobs.values()) {
          await tx.run(
            `INSERT INTO tts_jobs (id, status, record, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               record = excluded.record,
               updated_at = excluded.updated_at`,
            [job.id, job.status, JSON.stringify(job), new Date(job.createdAt).toISOString(), now],
          );
        }
        const known = new Set(this.jobs.keys());
        const ids = await tx.query<{ id?: string }>("SELECT id FROM tts_jobs");
        for (const row of ids) {
          if (row.id && !known.has(String(row.id))) {
            await tx.run("DELETE FROM tts_jobs WHERE id = ?", [String(row.id)]);
            // Do not leave ledger rows behind for a pruned job.
            await tx.run("DELETE FROM tts_job_segments WHERE job_id = ?", [String(row.id)]);
          }
        }
      });
    } catch (err) {
      console.warn(`[tts] 保存配音任务状态失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  private async runJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.status !== "queued" || !job.input) return;
    const abort = new AbortController();
    this.aborts.set(id, abort);
    job.status = "running";
    job.startedAt = Date.now();
    job.attempts = (job.attempts ?? 0) + 1;
    await this.persistJobs();
    let lastPersist = 0;
    try {
      const result = await this.synthesizeSpeech(job.input, (done, total) => {
        job.chunkDone = done;
        job.chunkTotal = total;
        job.progress = total > 0 ? Math.max(0, Math.min(0.99, done / total)) : undefined;
        if (done > 0) job.consecutiveAutoResumes = 0;
        const now = Date.now();
        // Throttle disk writes: a 25k script is ~30 chunks, each carrying the
        // full input text in the persisted record.
        if (done === total || now - lastPersist > 2_000) {
          lastPersist = now;
          void this.persistJobs();
        }
      }, abort.signal, job.id, (endpoint) => {
        job.lastEndpoint = endpoint;
        const hits = job.endpointsHit ?? [];
        if (!hits.includes(endpoint)) hits.push(endpoint);
        job.endpointsHit = hits;
      });
      job.status = "done";
      job.progress = 1;
      job.url = result.url;
      job.audioPath = result.audioPath;
      job.durationSec = result.durationSec;
      job.voiceId = result.voiceId;
      job.uploadId = result.uploadId;
      job.warnings = [...new Set([...(job.warnings ?? []), ...(result.warnings ?? [])])];
      job.cues = result.cues;
      job.error = undefined;
      // Link the finished audio back into the project's document -> script ->
      // audio chain, so a refresh (or a closed tab) still finds it. Reviewed
      // segment takes are owned by the segment ledger and must never replace
      // the script draft audio: doing so made the main TTS panel restore a
      // segment take whose preview "删除" then deleted the take's file.
      if (job.projectId && !job.segmentId && !job.input?.segmentId) {
        try {
          await this.attachDraftAudio(job.projectId, {
            uploadId: result.uploadId,
            url: result.url,
            voiceId: result.voiceId,
            durationSec: result.durationSec,
            chars: result.chars,
            jobId: job.id,
          });
        } catch (err) {
          console.warn(`[tts] 保存配音映射失败: ${String((err as Error)?.message ?? err)}`);
        }
      }
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      const aborted = abort.signal.aborted || err instanceof TtsAbortedError;
      if (aborted) {
        // User pressed 中断: keep the input and the cached segments so the
        // job can be resumed without starting over. Do not overwrite a newer
        // state when the user already re-queued it.
        if (job.status === "running") {
          job.status = "cancelled";
          job.error = undefined;
          job.finishedAt = Date.now();
        }
      } else if (
        isTransientTtsError(message) &&
        (job.consecutiveAutoResumes ?? 0) < MAX_TTS_AUTO_RESUME
      ) {
        // Keep the job queued (not failed): a restart, sleep/wake or TTS
        // container blip should continue the same long script. Count only
        // consecutive interruptions: completed segment progress replenishes
        // this budget, while a persistent outage still fails after the cap.
        job.consecutiveAutoResumes = (job.consecutiveAutoResumes ?? 0) + 1;
        job.status = "queued";
        job.error = `自动续跑（连续中断 ${job.consecutiveAutoResumes}/${MAX_TTS_AUTO_RESUME}）：${message}`;
        job.startedAt = undefined;
        job.finishedAt = undefined;
        const delay = Math.min(30_000, 2_000 * 2 ** Math.max(0, job.consecutiveAutoResumes - 1));
        setTimeout(() => this.enqueue(id), delay);
      } else {
        job.status = "failed";
        job.error = message;
        job.finishedAt = Date.now();
      }
    } finally {
      this.aborts.delete(id);
      // Keep the text for failed/queued/cancelled jobs so the UI can resume;
      // completed chunks are reused from the chunk cache.
      if (job.status === "done") {
        job.finishedAt = Date.now();
        job.input = undefined;
      }
      await this.persistJobs();
    }
  }

  /** Keep the newest finished jobs; running/queued ones are never dropped. */
  private pruneJobs(): void {
    // Keep enough completed single-take jobs alive for a reviewed script to
    // merge even when it contains many short paragraphs.
    const MAX_JOBS = 250;
    if (this.jobs.size <= MAX_JOBS) return;
    const finished = [...this.jobs.values()]
      .filter((job) => job.status === "done" || job.status === "failed" || job.status === "cancelled")
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const job of finished) {
      if (this.jobs.size <= MAX_JOBS) break;
      this.jobs.delete(job.id);
    }
  }

  private async synthesizeSpeech(
    body: SpeakBody,
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal,
    jobId?: string,
    onEndpoint?: (endpoint: string) => void,
  ): Promise<{
    audioPath: string;
    url: string;
    durationSec: number;
    voiceId: string;
    text: string;
    chars: number;
    uploadId: string;
    warnings: string[];
    cues: NarrationCue[];
  }> {
    const text = normalizeSpeakText(body);
    if (!text) throw new BadRequestException("text/markdown 不能为空");
    const warnings = collectIntegrityWarnings(body);
    try {
      const adapter = resolveTts(this.registry, body.adapterId);
      const dir = this.storage.uploadDir();
      this.storage.ensureDir(dir);
      const base = crypto.randomUUID();
      const voice = await adapter.synthesize(text, {
        voiceId: body.voiceId || "default",
        speed: body.speed,
        // The narration pipeline is MP3 end-to-end; WAV only on explicit request.
        format: body.format ?? "mp3",
        // Undefined lets the adapter pick the per-voice emotion, then the
        // global default; an explicit request still wins.
        emotion: body.emotion,
        styleDegree: typeof body.styleDegree === "number" ? Math.max(0.3, Math.min(0.9, body.styleDegree)) : 0.55,
        promptWav: body.promptWav,
        emotionPromptWav: body.emotionPromptWav,
        audioEnhance: body.audioEnhance,
        onProgress,
        signal,
        jobId,
        onEndpoint,
        forceRegenerate: body.forceRegenerate === true,
      } as any, { dir, basename: base }, builtinTtsContext);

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

      // The narration pipeline already returns MP3; only adapters that emit
      // WAV need the extra encode (MP3 is the default format).
      const wantMp3 = (body.format ?? "mp3") === "mp3";
      if (wantMp3 && !/\.mp3$/i.test(finalPath)) {
        const mp3 = finalPath.replace(/\.[a-z0-9]+$/i, ".mp3");
        await run(["-y", "-i", finalPath, "-c:a", "libmp3lame", "-b:a", "192k", mp3], { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 });
        if (fs.existsSync(mp3)) {
          // The intermediate WAV is hundreds of MB for a 25k script.
          if (finalPath !== voice.audioPath) fs.rmSync(finalPath, { force: true });
          fs.rmSync(voice.audioPath, { force: true });
          finalPath = mp3;
        }
      }

      // Register the generated file in the Postgres uploads table: the TTS
      // output is a first-class stored asset, not just bytes on disk.
      // The file is already written; if the registry insert fails we must
      // remove the orphan file so a later cleanup pass never double-counts
      // disk space for a TTS asset the app cannot address.
      let upload: Awaited<ReturnType<StorageService["register"]>>;
      try {
        upload = await this.storage.register(
          finalPath,
          path.basename(finalPath),
          "tts",
          fs.statSync(finalPath).size,
        );
        // Register success does not guarantee durability: the row may have
        // been written by a dying process (the 12-30 orphan-job batch was
        // produced during a server-restart window). Verify the physical file
        // is still reachable before we let the job flip to done.
        if (!fs.existsSync(finalPath)) {
          throw new Error(`TTS 音频已生成但文件不可读: ${finalPath}`);
        }
      } catch (err) {
        try {
          fs.rmSync(finalPath, { force: true });
        } catch {
          // Best-effort cleanup; the registry row (if any) is kept so the
          // orphan is still discoverable for an admin sweep.
        }
        throw err;
      }

      const name = path.basename(finalPath);
      return {
        audioPath: `uploads/${name}`,
        url: `/api/files/uploads/${encodeURIComponent(name)}`,
        durationSec,
        voiceId: voice.voiceId,
        text,
        chars: text.length,
        uploadId: upload.id,
        warnings,
        cues: buildNarrationCues(text, durationSec),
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
    private readonly db: DatabaseService,
    private readonly gpuLock: GpuResourceLockService,
  ) {}

  onModuleInit(): void {
    // Local TTS first: indexTTS2 default; CosyVoice optional (COSYVOICE_URL).
    // Segments are validated before they are cached, and the cache lives in
    // SQLite so a restart keeps every finished segment.
    this.registry.register(new MockTtsAdapter());
    this.registry.register(
      new IndexTts2Adapter({
        cache: new TtsChunkCacheStore(this.db),
        ledger: new TtsSegmentLedgerStore(this.db),
        gpuLock: this.gpuLock,
      }),
    );
    if (process.env.COSYVOICE_URL) {
      this.registry.register(new CosyVoiceAdapter());
    }
  }
}
