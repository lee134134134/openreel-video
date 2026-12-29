import type { SkillInput } from "@openreel/plugin-sdk";
import { apiRequest, resolveServerUrl } from "./api";

export interface OralizeInput {
  /** Source Markdown/plain-text document. */
  markdown: string;
  /** Minimum spoken length; the server defaults to 5,000 (standard pace). */
  minChars?: number;
  /** Tone guidance, e.g. "轻松科普" / "第一人称测评". */
  style?: string;
  /** Parallel LLM requests (1-6). */
  concurrency?: number;
  /** Active creative skills for oral-script writing. */
  skills?: SkillInput[];
  /** Owning project so the job survives refresh. */
  projectId?: string;
}

export interface OralizeResult {
  script: string;
  chars: number;
  minChars: number;
  meetsMinimum: boolean;
  sections: number;
  expansionPasses: number;
  /** Sections the LLM could not rewrite; the source text was used instead. */
  fallbackSections?: number;
  warning?: string;
}

export interface OralizeJob {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  stage?: string;
  progress?: number;
  projectId?: string;
  output?: OralizeResult;
  error?: string;
  updatedAt?: string;
}

/** Start a background oral-script job (survives page refresh). */
export async function startOralizeMarkdown(input: OralizeInput): Promise<OralizeJob> {
  return apiRequest<OralizeJob>("/tts/script", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getOralizeJob(id: string): Promise<OralizeJob> {
  return apiRequest<OralizeJob>(`/tts/script/jobs/${encodeURIComponent(id)}`);
}

export async function listOralizeJobs(): Promise<OralizeJob[]> {
  return apiRequest<OralizeJob[]>("/tts/script/jobs");
}

export async function cancelOralizeJob(id: string): Promise<OralizeJob> {
  return apiRequest<OralizeJob>(`/tts/script/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function resumeOralizeJob(id: string): Promise<OralizeJob> {
  return apiRequest<OralizeJob>(`/tts/script/jobs/${encodeURIComponent(id)}/resume`, { method: "POST" });
}

export interface NarrationCue {
  index: number;
  text: string;
  startTime: number;
  endTime: number;
}

export interface TtsIntegrityResult {
  warnings: string[];
  issues: Array<{ code: string; message: string }>;
  chars: number;
}

/** Server-side text-integrity check (truncation / dangling ending / brackets). */
export async function checkTtsIntegrity(text: string): Promise<TtsIntegrityResult> {
  return apiRequest<TtsIntegrityResult>("/tts/integrity", {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export interface TtsJobSegment {
  key: string;
  position: number;
  textChars: number;
  status: "pending" | "running" | "done" | "failed" | "superseded";
  source?: "cache" | "synthesized" | string;
  cacheKey?: string;
  durationSec?: number;
  error?: string;
  attempts?: number;
  issues?: {
    textVerify?: { similarity?: number; backend?: string; skipped?: boolean };
    speakerVerify?: { similarity?: number; backend?: string; skipped?: boolean };
  };
}

export interface TtsJobSegments {
  summary: { total: number; pending: number; running: number; done: number; failed: number; superseded?: number };
  segments: TtsJobSegment[];
}

export interface ReviewedSegmentJob {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  reviewStatus?: "pending" | "accepted" | "rejected";
  reviewedAt?: number;
  reviewNote?: string;
  segmentId?: string;
  sourceRevision?: string;
  takeId?: string;
  url?: string;
  uploadId?: string;
  durationSec?: number;
  error?: string;
}

export async function createReviewedSegmentJob(input: {
  text: string;
  projectId: string;
  voiceId: string;
  segmentId?: string;
  sourceRevision?: string;
  takeId?: string;
  emotion?: string;
  bgmMood?: string;
  forceRegenerate?: boolean;
}): Promise<{ id: string }> {
  return apiRequest<{ id: string }>("/tts/jobs", {
    method: "POST",
    body: JSON.stringify({ ...input, adapterId: "indextts2", format: "mp3" }),
  });
}

export async function getReviewedSegmentJob(id: string): Promise<ReviewedSegmentJob> {
  return apiRequest<ReviewedSegmentJob>(`/tts/jobs/${encodeURIComponent(id)}`);
}

export async function reviewReviewedSegmentJob(input: {
  id: string;
  projectId: string;
  reviewStatus: "pending" | "accepted" | "rejected";
  reviewNote?: string;
}): Promise<ReviewedSegmentJob> {
  const { id, ...body } = input;
  return apiRequest<ReviewedSegmentJob>(`/tts/jobs/${encodeURIComponent(id)}/review`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function mergeReviewedSegments(input: {
  projectId: string;
  jobIds: string[];
}): Promise<{ url: string; uploadId: string; durationSec: number; filename: string }> {
  return apiRequest("/tts/script/segments/merge", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Map reviewed, done segment jobs to downloadable audio in script order. */
export interface ReviewedSegmentTimelineEntry {
  jobId: string;
  url: string;
  uploadId: string;
  durationSec: number;
  filename: string;
}

export async function mapReviewedSegmentsToTimeline(input: {
  projectId: string;
  jobIds: string[];
}): Promise<{
  segments: ReviewedSegmentTimelineEntry[];
  skipped?: Array<{ jobId: string; reason: string }>;
}> {
  return apiRequest<{
    segments: ReviewedSegmentTimelineEntry[];
    skipped?: Array<{ jobId: string; reason: string }>;
  }>("/tts/script/segments/timeline", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Per-segment ledger for a background TTS job (cache hits + failed reasons). */
export async function getTtsJobSegments(id: string): Promise<TtsJobSegments> {
  return apiRequest<TtsJobSegments>(`/tts/jobs/${encodeURIComponent(id)}/segments`);
}

export interface ScriptDraftVersion {
  id: string;
  chars: number;
  preview: string;
  docName?: string | null;
  createdAt: string;
}

export async function listScriptDraftVersions(projectId: string): Promise<ScriptDraftVersion[]> {
  return apiRequest<ScriptDraftVersion[]>(
    `/tts/script/draft/versions?projectId=${encodeURIComponent(projectId)}`,
  );
}

export async function restoreScriptDraftVersion(
  projectId: string,
  versionId: string,
): Promise<ScriptDraft> {
  return apiRequest<ScriptDraft>(
    `/tts/script/draft/versions/${encodeURIComponent(versionId)}/restore`,
    {
      method: "POST",
      body: JSON.stringify({ projectId }),
    },
  );
}

/** Start a digital-human (live I2V/TTS) job from the current oral script. */
export async function createDigitalHumanVideo(input: {
  text: string;
  voiceId?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1";
  targetDurationSec?: number;
}): Promise<{ id: string; state?: string }> {
  return apiRequest<{ id: string; state?: string }>("/videogen/live", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface ScriptDraft {
  script: string;
  docName?: string | null;
  docSource?: string | null;
  /** Latest generated audio linked to this document -> script chain. */
  audio?: ScriptAudio | null;
  updatedAt?: string;
}

const TTS_WORKSPACE_KEY = "openreel-tts-workspace";

/**
 * Stable key for the TTS workspace (document -> script -> audio chain).
 *
 * The editor project id is regenerated on every page load unless a project
 * was explicitly saved and reopened, so keying drafts by it made them
 * unreachable after a refresh. A per-browser id kept in localStorage makes
 * the chain survive refreshes and new project instances.
 */
export function ttsWorkspaceId(): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "default";
    const existing = window.localStorage.getItem(TTS_WORKSPACE_KEY);
    if (existing) return existing;
    const id = crypto.randomUUID();
    window.localStorage.setItem(TTS_WORKSPACE_KEY, id);
    return id;
  } catch {
    return "default";
  }
}

/** Durable reference to the audio generated from a project's oral script. */
export interface ScriptAudio {
  uploadId: string | null;
  /** Server path served under /api/files/... (re-fetchable after refresh). */
  url: string;
  voiceId?: string | null;
  durationSec?: number | null;
  chars?: number | null;
  jobId?: string | null;
  updatedAt?: string;
}

/** The saved 口播稿 draft for a project, or null when nothing was saved yet. */
export function getScriptDraft(projectId: string): Promise<ScriptDraft | null> {
  return apiRequest<ScriptDraft | null>(`/tts/script/draft?projectId=${encodeURIComponent(projectId)}`);
}

/** Persist the 口播稿 draft so a refresh (or another browser) restores it. */
export function saveScriptDraft(input: {
  projectId: string;
  script: string;
  docName?: string | null;
  docSource?: string | null;
}): Promise<ScriptDraft> {
  return apiRequest<ScriptDraft>("/tts/script/draft", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** Link the generated audio to the project's draft chain (survives refresh). */
export function saveScriptAudio(input: {
  projectId: string;
  uploadId?: string | null;
  url?: string | null;
  voiceId?: string | null;
  durationSec?: number | null;
  chars?: number | null;
  jobId?: string | null;
}): Promise<ScriptAudio> {
  return apiRequest<ScriptAudio>("/tts/script/audio", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** Remove the audio link for a project (deleted or promoted to project media). */
export function clearScriptAudio(projectId: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(`/tts/script/audio?projectId=${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

/** Re-download a persisted script audio so the panel can show it after refresh. */
export async function fetchScriptAudio(audio: ScriptAudio): Promise<Blob> {
  const response = await fetch(resolveServerUrl(audio.url));
  if (!response.ok) throw new Error(`读取配音失败 (${response.status})`);
  return await response.blob();
}
