import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  VideogenPlan,
  VideogenJobDTO,
  VideogenPlanOptions,
  VideogenScenePlan,
  VideogenClip,
  VideoEvalReport,
  VideogenSceneStatus,
  VideogenSceneReviewEvent,
  VideogenSceneTakeArchive,
  VideogenReviewStatus,
} from "@openreel/plugin-sdk";
import { DatabaseService } from "../database/database.module";
import { VideogenRegistry, TtsRegistry } from "../registry/registry.module";
import { StorageService } from "../storage/storage.service";
import { SettingsService } from "../config/settings.module";
import { RenderService } from "../render/render.service";
import { selectPreferredTts } from "../tts/adapter-context";
import { hasVideoStreamUse, probeVideoDurationUse } from "../render/ffmpeg.utils";
import { VideoEvalService } from "./video-eval.service";
import { isLocalOnly } from "./local-mode";
import { readImageGenConfig } from "./image-generation.client";
import { ComfyUiService } from "./comfyui/service";
import { extractLastUsableFrame, isBlackMedia } from "./media-quality";
import { readClipCheckpoint, writeClipCheckpoint } from "./clip-checkpoint";

export function dimsFor(ratio: VideogenPlanOptions["aspectRatio"], res: number): { width: number; height: number } {
  const base = res;
  switch (ratio) {
    case "16:9": return { width: Math.round((base * 16) / 9 / 2) * 2, height: base };
    case "9:16": return { width: base, height: Math.round((base * 16) / 9 / 2) * 2 };
    case "1:1": return { width: base, height: base };
    case "4:5": return { width: base, height: Math.round((base * 5) / 4 / 2) * 2 };
  }
}

/** How many times a sleep/network-interrupted video job resumes by itself. */
const MAX_VIDEO_AUTO_RESUME = Math.max(0, Number(process.env.VIDEOGEN_MAX_AUTO_RESUME ?? 3) || 0);

/**
 * Identity of one media file for compose-resume. A regenerated scene keeps the
 * same path and often the same metadata, but its size/mtime changes: including
 * both prevents reusing a stale final MP4 after "regenerate this shot".
 */
function mediaFingerprint(file: string | undefined): string {
  if (!file) return "";
  try {
    const stat = fs.statSync(file);
    return `${file}|${stat.size}|${stat.mtimeMs}`;
  } catch {
    return `${file}|missing`;
  }
}

function clipFingerprint(clip: VideogenClip): string {
  const still = typeof clip.kind_meta?.still === "string" ? mediaFingerprint(clip.kind_meta.still) : "";
  const frames = Array.isArray(clip.frames)
    ? clip.frames.map((frame) => mediaFingerprint(String(frame))).join(",")
    : "";
  return [mediaFingerprint(clip.mediaPath), mediaFingerprint(clip.audioPath), still, frames].join(";");
}

export function areCurrentVideogenScenesApproved(
  statuses: readonly VideogenSceneStatus[] | undefined,
  sceneCount: number,
): boolean {
  if (!statuses || statuses.length !== sceneCount || sceneCount === 0) return false;
  return Array.from({ length: sceneCount }, (_, index) => {
    const scene = statuses.find((item) => item.index === index);
    return Boolean(
      scene &&
      scene.reviewStatus === "approved" &&
      scene.clipFingerprint &&
      scene.reviewFingerprint === scene.clipFingerprint,
    );
  }).every(Boolean);
}

function runtimeSceneStatus(
  index: number,
  scene: VideogenScenePlan,
  clip: VideogenClip,
  previous: VideogenSceneStatus | undefined,
  preview: { url: string; kind: "video" | "image" } | undefined,
  forcePending = false,
): VideogenSceneStatus {
  const fingerprint = clipFingerprint(clip);
  const reviewStillApplies =
    !forcePending && previous?.reviewFingerprint === fingerprint && previous.reviewStatus !== "pending";
  return {
    index,
    state: scene.locked ? "locked" : "done",
    reviewStatus: reviewStillApplies ? previous.reviewStatus : "pending",
    reviewNotes: reviewStillApplies ? previous.reviewNotes : undefined,
    reviewedAt: reviewStillApplies ? previous.reviewedAt : undefined,
    reviewEvents: previous?.reviewEvents,
    archivedTakes: previous?.archivedTakes,
    clipFingerprint: fingerprint,
    reviewFingerprint: reviewStillApplies ? fingerprint : undefined,
    previewUrl: preview?.url,
    previewKind: preview?.kind,
  };
}

function isTransientVideogenError(message: string): boolean {
  return /超时|timeout|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|连接中断|网络|服务不可达|restart|重启|terminated|killed/i.test(
    message,
  );
}

@Injectable()
export class VideogenService {
  private readonly active = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly owner = `videogen-${process.pid}-${Math.random().toString(16).slice(2)}`;
  private readonly leaseMs = Math.max(15_000, Number(process.env.VIDEOGEN_JOB_LEASE_MS ?? 120_000) || 120_000);
  private readonly heartbeats = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly db: DatabaseService,
    private readonly registry: VideogenRegistry,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
    private readonly render: RenderService,
    private readonly ttsRegistry: TtsRegistry,
    private readonly evaluator: VideoEvalService,
  ) {}

  async create(plan: VideogenPlan, adapterId?: string, projectId?: string): Promise<VideogenJobDTO> {
    const id = crypto.randomUUID();
    const now = this.db.now();
    await this.db.run(
      "INSERT INTO videogen_jobs (id, state, progress, stage, error, plan, adapter_id, project_id, duration_sec, video_path, created_at, updated_at) VALUES (?, 'draft', 0, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?)",
      [id, JSON.stringify(this.normalizePlan(plan)), this.resolveAdapterId(adapterId), projectId ?? null, now, now],
    );
    return (await this.get(id))!;
  }

  /**
   * Pick an adapter that can actually produce output in the current environment.
   * "cinematic" can always produce a real MP4: real AI stills when ComfyUI/IMAGE_*
   * is configured, otherwise a text-relevant local card animated with camera motion.
   * "local-compose" remains available as an explicit fallback (slide-deck style).
   */
  private resolveAdapterId(requested?: string): string {
    const id = requested?.trim() || "auto";
    if (id && id !== "auto") return id;
    return "cinematic";
  }

  /** Agent-authored plans can be structurally incomplete; fill safe defaults
   * here so a partial plan renders instead of poisoning the whole UI. */
  private normalizePlan(plan: VideogenPlan): VideogenPlan {
    const source = (plan ?? {}) as Partial<VideogenPlan>;
    const options = { ...(source.options ?? {}) } as Partial<VideogenPlanOptions>;
    options.title = String(options.title ?? "").trim() || "未命名视频";
    // Landscape is the default for all generated videos; only an explicit
    // plan option may request portrait/square.
    options.aspectRatio = options.aspectRatio ?? "16:9";
    options.fps = options.fps ?? 24;
    // Default to the 480p review cut. 720p is a publish-only rendition
    // produced after human review, never a direct generation target. Explicit
    // 1080/2160 values stay accepted for backwards compatibility/advanced
    // publishing; a legacy `VIDEOGEN_RESOLUTION=720` env is downgraded to 480
    // so generation can never request a 720p source.
    const forcedRaw = String(process.env.VIDEOGEN_RESOLUTION ?? "").trim();
    const forcedNumber = forcedRaw ? Number(forcedRaw) : Number.NaN;
    const forced = Number.isFinite(forcedNumber) && forcedNumber > 0
      ? ([480, 1080, 2160].includes(forcedNumber) ? forcedNumber : 480)
      : undefined;
    const requested = Number(options.resolution);
    options.resolution = (forced ?? ([480, 1080, 2160].includes(requested) ? requested : 480)) as VideogenPlanOptions["resolution"];
    const rawScenes = Array.isArray(source.scenes) ? source.scenes : [];
    const scenes = rawScenes.map((scene, index) => {
      const item = (scene ?? {}) as Partial<VideogenScenePlan>;
      const beats = Array.isArray(item.beats)
        ? item.beats.map((beat) => String(beat ?? "").trim()).filter(Boolean).slice(0, 4)
        : [];
      const narration = String(item.narration ?? item.subtitle ?? "").trim() || " ";
      // The plan decides its own shot length. Keep a technical floor so a
      // zero-length scene cannot break ffmpeg, but never clamp long takes or
      // drop scenes beyond an arbitrary count.
      const durationSec = Number.isFinite(item.durationSec) && Number(item.durationSec) > 0
        ? Math.max(2, Number(item.durationSec))
        : Math.max(3, Math.round((narration.length / 4.5) * 10) / 10);
      return {
        ...item,
        index: Number.isFinite(item.index) ? Number(item.index) : index,
        narration,
        subtitle: item.subtitle ?? item.narration ?? item.narration,
        durationSec,
        visualPrompt: item.visualPrompt ?? item.narration ?? options.title,
        beats: beats.length > 1 ? beats : undefined,
      } as VideogenScenePlan;
    });
    return {
      options: options as VideogenPlanOptions,
      continuityBible: String(source.continuityBible ?? "").trim() || undefined,
      characters: Array.isArray(source.characters) ? source.characters : undefined,
      scenes,
      estimatedDurationSec:
        Number(source.estimatedDurationSec) > 0
          ? Number(source.estimatedDurationSec)
          : scenes.reduce((sum, scene) => sum + scene.durationSec, 0),
    } as VideogenPlan;
  }

  async start(id: string): Promise<void> {
    if (this.active.has(id)) return;
    await this.update(id, { state: "queued", stage: "等待执行", progress: 0, error: "" });
    void this.execute(id).catch((err) => {
      void this.update(id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
  }

  async retry(id: string): Promise<VideogenJobDTO> {
    const job = await this.get(id);
    if (!job) throw new Error(`videogen job not found: ${id}`);
    if (this.active.has(id)) return job;
    this.cancelled.delete(id);
    await this.db.run("UPDATE videogen_jobs SET attempts = 0 WHERE id = ?", [id]);
    // Retrying a failed job re-enters execute(), which restores every valid
    // clip from clips.json (clip-checkpoint) and only regenerates the FAILED /
    // missing scenes; previously completed scenes are reused instead of rerun.
    await this.update(id, { state: "queued", stage: "重新排队", progress: 0, error: "" });
    void this.execute(id).catch((err) => {
      void this.update(id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
    return (await this.get(id))!;
  }

  async cancel(id: string): Promise<VideogenJobDTO> {
    const job = await this.get(id);
    if (!job) throw new Error(`videogen job not found: ${id}`);
    if (["done", "failed", "cancelled"].includes(job.state)) return job;
    this.cancelled.add(id);
    // Best-effort: terminate active ffmpeg render subprocess so interruption is immediate.
    try {
      await this.render.cancelByVideogenJob(id);
    } catch {
      // ignore; execute() will still observe cancelled state at next checkpoint
    }
    this.stopHeartbeat(id);
    await this.update(id, { state: "cancelled", stage: "已中断（可继续）", error: "用户已中断生成" });
    return (await this.get(id))!;
  }

  private assertNotCancelled(id: string): void {
    if (!this.cancelled.has(id)) return;
    const err = new Error("用户已中断生成");
    (err as Error & { cancelled?: boolean }).cancelled = true;
    throw err;
  }

  async update(
    id: string,
    patch: Partial<{
      state: string;
      progress: number;
      stage: string;
      error: string;
      durationSec: number;
      videoPath: string | null;
      reviewCutPath: string | null;
      reviewStatus: "pending" | "approved" | "rejected";
      reviewNotes: string | null;
      reviewedAt: string | null;
      publishVideoPath: string | null;
      publishRendition: unknown;
      adapterId: string;
      warnings: string[];
      eval: VideoEvalReport | null;
      sceneStatus: VideogenSceneStatus[];
    }>,
  ): Promise<void> {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.progress !== undefined) { sets.push("progress = ?"); values.push(patch.progress); }
    if (patch.stage !== undefined) { sets.push("stage = ?"); values.push(patch.stage); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.durationSec !== undefined) { sets.push("duration_sec = ?"); values.push(patch.durationSec); }
    if (patch.videoPath !== undefined) { sets.push("video_path = ?"); values.push(patch.videoPath); }
    if (patch.reviewCutPath !== undefined) { sets.push("review_cut_path = ?"); values.push(patch.reviewCutPath); }
    if (patch.reviewStatus !== undefined) { sets.push("review_status = ?"); values.push(patch.reviewStatus); }
    if (patch.reviewNotes !== undefined) { sets.push("review_notes = ?"); values.push(patch.reviewNotes); }
    if (patch.reviewedAt !== undefined) { sets.push("reviewed_at = ?"); values.push(patch.reviewedAt); }
    if (patch.publishVideoPath !== undefined) { sets.push("publish_video_path = ?"); values.push(patch.publishVideoPath); }
    if (patch.publishRendition !== undefined) { sets.push("publish_rendition_json = ?"); values.push(patch.publishRendition === null ? null : JSON.stringify(patch.publishRendition)); }
    if (patch.adapterId !== undefined) { sets.push("adapter_id = ?"); values.push(patch.adapterId); }
    if (patch.warnings !== undefined) { sets.push("warnings = ?"); values.push(JSON.stringify(patch.warnings)); }
    if (patch.eval !== undefined) {
      sets.push("eval_json = ?");
      values.push(patch.eval === null ? null : JSON.stringify(patch.eval));
    }
    if (patch.sceneStatus !== undefined) { sets.push("scene_status_json = ?"); values.push(JSON.stringify(patch.sceneStatus)); }
    if (!sets.length) return;
    if (patch.state && ["done", "failed", "cancelled"].includes(patch.state)) {
      sets.push("lease_owner = NULL");
      sets.push("lease_expires_at = NULL");
    }
    sets.push("updated_at = ?");
    values.push(this.db.now(), id);
    await this.db.run(`UPDATE videogen_jobs SET ${sets.join(", ")} WHERE id = ?`, values);
  }

  /** Record human review for the 480p review cut; approval unlocks 720p upscale. */
  async review(
    id: string,
    input: { status: "approved" | "rejected" | "pending"; notes?: string },
  ): Promise<VideogenJobDTO> {
    const job = await this.get(id);
    if (!job) throw new Error(`videogen job not found: ${id}`);
    if (job.state !== "done" || !job.videoUrl) throw new Error("任务尚未完成，无法审核");
    if (input.status === "approved") {
      if (!job.eval?.passed) throw new Error("质量自检尚未通过，无法审核通过（请先重新自检）");
    }
    const notes = String(input.notes ?? "").trim();
    await this.update(id, {
      reviewStatus: input.status,
      reviewNotes: notes || null,
      reviewedAt: input.status === "pending" ? null : this.db.now(),
      // Rejecting/returning to pending invalidates any earlier publish rendition.
      ...(input.status !== "approved" ? { publishVideoPath: null, publishRendition: null } : {}),
    });
    return (await this.get(id))!;
  }

  async get(id: string): Promise<VideogenJobDTO | undefined> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM videogen_jobs WHERE id = ?", [id]);
    if (!row) return undefined;
    const videoPath = row.video_path ? String(row.video_path).replace(/^\/+/, "") : undefined;
    const reviewCutPath = row.review_cut_path ? String(row.review_cut_path).replace(/^\/+/, "") : undefined;
    const publishVideoPath = row.publish_video_path ? String(row.publish_video_path).replace(/^\/+/, "") : undefined;
    return {
      id: String(row.id),
      state: String(row.state) as VideogenJobDTO["state"],
      progress: Number(row.progress),
      stage: row.stage ? String(row.stage) : undefined,
      error: row.error ? String(row.error) : undefined,
      plan: JSON.parse(String(row.plan)) as VideogenPlan,
      adapterId: row.adapter_id ? String(row.adapter_id) : undefined,
      projectId: row.project_id ? String(row.project_id) : undefined,
      durationSec: row.duration_sec === null ? undefined : Number(row.duration_sec),
      warnings: row.warnings ? (JSON.parse(String(row.warnings)) as string[]) : undefined,
      eval: row.eval_json ? (JSON.parse(String(row.eval_json)) as VideoEvalReport) : undefined,
      sceneStatus: row.scene_status_json ? (JSON.parse(String(row.scene_status_json)) as VideogenJobDTO["sceneStatus"]) : undefined,
      videoUrl: videoPath ? `/api/files/${videoPath}` : undefined,
      reviewCutUrl: reviewCutPath
        ? `/api/files/${reviewCutPath}`
        : videoPath
          ? `/api/files/${videoPath}`
          : undefined,
      reviewStatus: (row.review_status ? String(row.review_status) : "pending") as VideogenJobDTO["reviewStatus"],
      reviewNotes: row.review_notes ? String(row.review_notes) : undefined,
      reviewedAt: row.reviewed_at ? String(row.reviewed_at) : undefined,
      publishVideoUrl: publishVideoPath ? `/api/files/${publishVideoPath}` : undefined,
      publishRendition: row.publish_rendition_json
        ? (JSON.parse(String(row.publish_rendition_json)) as VideogenJobDTO["publishRendition"])
        : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  async list(projectId?: string): Promise<VideogenJobDTO[]> {
    // Keep unassigned legacy jobs available in the global list, but do not leak
    // completed history into every project's thread. Still expose unfinished
    // legacy work in project views so a refresh can recover it.
    const query = projectId
      ? "SELECT id FROM videogen_jobs WHERE project_id = ? OR (project_id IS NULL AND state IN ('queued', 'running', 'draft', 'awaiting_scene_review')) ORDER BY created_at DESC LIMIT 100"
      : "SELECT id FROM videogen_jobs ORDER BY created_at DESC LIMIT 100";
    const rows = await this.db.query<Record<string, unknown>>(query, projectId ? [projectId] : []);
    const jobs = await Promise.all(rows.map((row) => this.get(String(row.id))));
    return jobs.filter((job): job is VideogenJobDTO => Boolean(job));
  }

  /** Jobs left queued/running by a previous server process (crash or restart). */
  async listRecoverable(): Promise<VideogenJobDTO[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id FROM videogen_jobs WHERE state IN ('queued', 'running') ORDER BY created_at ASC",
    );
    const jobs = await Promise.all(rows.map((row) => this.get(String(row.id))));
    return jobs.filter((job): job is VideogenJobDTO => Boolean(job));
  }

  async listClaimable(): Promise<VideogenJobDTO[]> {
    const now = this.db.now();
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id FROM videogen_jobs WHERE state = 'queued' OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) ORDER BY created_at ASC",
      [now],
    );
    const jobs = await Promise.all(rows.map((row) => this.get(String(row.id))));
    return jobs.filter((job): job is VideogenJobDTO => Boolean(job));
  }

  private async claim(id: string): Promise<boolean> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + this.leaseMs).toISOString();
    const result = await this.db.run(
      "UPDATE videogen_jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND (state = 'queued' OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))",
      [this.owner, expiresAt, now, id, now],
    );
    return result.changes > 0;
  }

  private async renewLease(id: string): Promise<boolean> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + this.leaseMs).toISOString();
    const result = await this.db.run(
      "UPDATE videogen_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND state = 'running'",
      [expiresAt, now, id, this.owner],
    );
    return result.changes > 0;
  }

  private async releaseClaim(id: string, stage = "服务重启后继续执行"): Promise<boolean> {
    const result = await this.db.run(
      "UPDATE videogen_jobs SET state = 'queued', stage = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND state = 'running'",
      [stage, this.db.now(), id, this.owner],
    );
    return result.changes > 0;
  }

  private startHeartbeat(id: string): void {
    this.stopHeartbeat(id);
    this.heartbeats.set(
      id,
      setInterval(() => {
        void this.renewLease(id).catch(() => undefined);
      }, Math.max(5_000, Math.floor(this.leaseMs / 3))),
    );
  }

  private stopHeartbeat(id: string): void {
    const timer = this.heartbeats.get(id);
    if (timer) clearInterval(timer);
    this.heartbeats.delete(id);
  }

  /**
   * Put jobs that were still queued/running when the process exited back into
   * the queue so the UI keeps showing them as 进行中 instead of a stuck task.
   * execute() reuses the per-scene checkpoint, so finished shots are not redone.
   */
  async resumeAfterRestart(): Promise<void> {
    try {
      const recoverable = await this.listClaimable().catch(async () => this.listRecoverable());
      for (const job of recoverable) {
        if (this.active.has(job.id)) continue;
        const claimed = await this.claim(job.id).catch(() => false);
        if (!claimed) continue;
        await this.update(job.id, { state: "queued", stage: "服务重启后继续执行", error: "" });
        void this.execute(job.id, { alreadyClaimed: true }).catch((err) => {
          void this.update(job.id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
        });
      }
    } catch (err) {
      console.warn(`[videogen] resume skipped (DB unavailable): ${String((err as Error)?.message ?? err).slice(0, 240)}`);
    }
  }

  async updateScene(jobId: string, sceneIndex: number, patch: Partial<VideogenScenePlan>): Promise<VideogenJobDTO> {
    const job = await this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    if (this.active.has(jobId)) throw new Error("任务正在执行中，暂不能修改分镜");
    if (!Number.isInteger(sceneIndex) || sceneIndex < 0) throw new Error(`scene not found: ${sceneIndex}`);
    const currentScene = job.plan.scenes[sceneIndex];
    if (!currentScene) throw new Error(`scene not found: ${sceneIndex}`);
    const sceneChanged = Object.entries(patch).some(
      ([key, value]) =>
        key !== "locked" &&
        JSON.stringify(value) !== JSON.stringify((currentScene as unknown as Record<string, unknown>)[key]),
    );
    const scenes = job.plan.scenes.map((scene, i) => (i === sceneIndex ? { ...scene, ...patch, index: scene.index ?? i } : scene));
    const archivedTake = sceneChanged
      ? this.archiveSceneTake(jobId, sceneIndex, String(scenes[sceneIndex].index ?? sceneIndex), job.sceneStatus?.[sceneIndex])
      : undefined;
    if (sceneChanged) this.invalidateSceneCheckpoint(jobId, String(scenes[sceneIndex].index ?? sceneIndex));
    const sceneStatus = (job.sceneStatus ?? []).map((status) =>
      sceneChanged && status.index === sceneIndex
        ? {
            ...status,
            archivedTakes: archivedTake
              ? [...(status.archivedTakes ?? []), archivedTake].slice(-50)
              : status.archivedTakes,
            reviewStatus: "pending" as const,
            reviewNotes: undefined,
            reviewedAt: undefined,
            clipFingerprint: undefined,
            reviewFingerprint: undefined,
            previewUrl: undefined,
            previewKind: undefined,
          }
        : status,
    );
    const plan = { ...job.plan, scenes, estimatedDurationSec: scenes.reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0) };
    await this.db.run(
      sceneChanged && job.state === "done"
        ? "UPDATE videogen_jobs SET plan = ?, state = 'draft', progress = 0, stage = '分镜已修改，需重新生成', video_path = NULL, review_cut_path = NULL, review_status = 'pending', review_notes = NULL, reviewed_at = NULL, publish_video_path = NULL, publish_rendition_json = NULL, eval_json = NULL, updated_at = ? WHERE id = ?"
        : "UPDATE videogen_jobs SET plan = ?, updated_at = ? WHERE id = ?",
      [JSON.stringify(plan), this.db.now(), jobId],
    );
    if (job.sceneStatus && sceneChanged) await this.update(jobId, { sceneStatus });
    return (await this.get(jobId))!;
  }

  private invalidateSceneCheckpoint(jobId: string, key: string): void {
    const checkpointPath = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`, "clips.json");
    if (!fs.existsSync(checkpointPath)) return;
    try {
      const checkpoint = readClipCheckpoint(checkpointPath);
      if (!(key in checkpoint)) return;
      delete checkpoint[key];
      writeClipCheckpoint(checkpointPath, checkpoint);
    } catch {
      // Generation will re-check the checkpoint and fail closed if it is unreadable.
    }
  }

  private archiveSceneTake(
    jobId: string,
    sceneIndex: number,
    checkpointKey: string,
    status?: VideogenSceneStatus,
  ): VideogenSceneTakeArchive | undefined {
    const checkpointPath = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`, "clips.json");
    const clip = readClipCheckpoint(checkpointPath)[checkpointKey];
    if (!clip?.mediaPath) return undefined;
    const fingerprint = clipFingerprint(clip);
    const existing = status?.archivedTakes?.find((take) => take.fingerprint === fingerprint);
    if (existing) return existing;

    const outDir = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`);
    const archiveDir = path.join(outDir, "scene-takes", String(sceneIndex), `${fingerprint.slice(0, 20)}-${Date.now()}`);
    fs.mkdirSync(archiveDir, { recursive: true });
    const realOutDir = fs.realpathSync(outDir);
    const copyAsset = (source: string | undefined, name: string): string | undefined => {
      if (!source) return undefined;
      try {
        const realSource = fs.realpathSync(source);
        const relative = path.relative(realOutDir, realSource);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(realSource).isFile()) {
          return undefined;
        }
        const target = path.join(archiveDir, `${name}${path.extname(realSource)}`);
        fs.copyFileSync(realSource, target);
        return target;
      } catch {
        return undefined;
      }
    };
    const mediaPath = copyAsset(clip.mediaPath, "media");
    if (!mediaPath) return undefined;
    const audioPath = copyAsset(clip.audioPath, "audio");
    const frames = clip.frames?.map((frame, index) => copyAsset(frame, `frame-${index}`)).filter(
      (frame): frame is string => Boolean(frame),
    );
    const archivedClip: VideogenClip = {
      ...clip,
      mediaPath,
      audioPath,
      frames: frames?.length ? frames : undefined,
    };
    fs.writeFileSync(path.join(archiveDir, "clip.json"), JSON.stringify(archivedClip, null, 2));
    const preview = this.scenePreview(jobId, archivedClip);
    return {
      fingerprint,
      archivedAt: this.db.now(),
      ...(preview ? { previewUrl: preview.url, previewKind: preview.kind } : {}),
    };
  }

  async reviewScene(
    jobId: string,
    sceneIndex: number,
    input: { status: VideogenReviewStatus; notes?: string },
  ): Promise<VideogenJobDTO> {
    const job = await this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    if (job.state !== "awaiting_scene_review") throw new Error("当前任务不在逐镜审核阶段");
    if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || sceneIndex >= job.plan.scenes.length) {
      throw new Error(`scene not found: ${sceneIndex}`);
    }
    if (!["pending", "approved", "rejected"].includes(input.status)) {
      throw new Error("无效的镜头审核状态");
    }
    const scene = job.plan.scenes[sceneIndex];
    const key = String(scene.index ?? sceneIndex);
    const checkpoint = readClipCheckpoint(
      path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`, "clips.json"),
    );
    const clip = checkpoint[key];
    if (!clip || !(await this.usableCheckpointClip(clip))) {
      throw new Error("当前镜头素材不存在或不可播放，请先重生成该镜头");
    }
    if (input.status === "approved" && !this.scenePreview(jobId, clip)) {
      throw new Error("当前镜头没有安全可用的预览，不能审核通过；请重新生成该镜头");
    }
    const fingerprint = clipFingerprint(clip);
    const current = job.sceneStatus?.find((status) => status.index === sceneIndex);
    if (!current?.clipFingerprint || current.clipFingerprint !== fingerprint) {
      const sceneStatus = (job.sceneStatus ?? []).map((status) =>
        status.index === sceneIndex
          ? {
              ...status,
              reviewStatus: "pending" as const,
              reviewNotes: undefined,
              reviewedAt: undefined,
              clipFingerprint: fingerprint,
              reviewFingerprint: undefined,
            }
          : status,
      );
      await this.update(jobId, { sceneStatus });
      throw new Error("镜头素材已变化，旧审核已失效；请刷新后重新审核");
    }
    const reviewedAt = input.status === "pending" ? undefined : this.db.now();
    const notes = String(input.notes ?? "").trim().slice(0, 500) || undefined;
    const reviewEvents = [
      ...(current.reviewEvents ?? []),
      {
        status: input.status,
        fingerprint,
        reviewedAt: this.db.now(),
        ...(notes ? { notes } : {}),
      } satisfies VideogenSceneReviewEvent,
    ].slice(-50);
    const sceneStatus = (job.sceneStatus ?? []).map((status) =>
      status.index === sceneIndex
        ? {
            ...status,
            reviewStatus: input.status,
            reviewNotes: notes,
            reviewedAt,
            reviewFingerprint: input.status === "pending" ? undefined : fingerprint,
            reviewEvents,
          }
        : status,
    );
    await this.update(jobId, { sceneStatus });
    return (await this.get(jobId))!;
  }

  /** Start 480p composition only after every current scene take is approved. */
  async composeReviewedScenes(jobId: string): Promise<VideogenJobDTO> {
    const job = await this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    if (job.state !== "awaiting_scene_review") throw new Error("当前任务不在逐镜审核阶段");
    if (!areCurrentVideogenScenesApproved(job.sceneStatus, job.plan.scenes.length)) {
      throw new Error("所有当前镜头都必须审核通过后才能合成");
    }
    const checkpoint = readClipCheckpoint(
      path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`, "clips.json"),
    );
    for (let index = 0; index < job.plan.scenes.length; index += 1) {
      const scene = job.plan.scenes[index];
      const clip = checkpoint[String(scene.index ?? index)];
      const status = job.sceneStatus?.find((item) => item.index === index);
      if (!clip || !(await this.usableCheckpointClip(clip)) || clipFingerprint(clip) !== status?.clipFingerprint) {
        const sceneStatus = (job.sceneStatus ?? []).map((item) =>
          item.index === index
            ? {
                ...item,
                reviewStatus: "pending" as const,
                reviewNotes: undefined,
                reviewedAt: undefined,
                reviewFingerprint: undefined,
              }
            : item,
        );
        await this.update(jobId, { sceneStatus });
        throw new Error(`第 ${index + 1} 个镜头素材已变化或丢失，需重新生成并审核`);
      }
    }
    await this.update(jobId, {
      state: "queued",
      stage: "逐镜审核通过，等待合成",
      progress: 0.5,
      error: "",
    });
    void this.execute(jobId).catch((error) => {
      void this.update(jobId, {
        state: "failed",
        stage: "失败",
        error: String((error as Error)?.message ?? error),
      });
    });
    return (await this.get(jobId))!;
  }

  async regenerateScene(jobId: string, sceneIndex: number, patch?: Partial<VideogenScenePlan>): Promise<VideogenJobDTO> {
    const job = await this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    if (this.active.has(jobId)) throw new Error("任务正在执行中，请稍后再重生成单镜头");
    if (patch && Object.keys(patch).length > 0) await this.updateScene(jobId, sceneIndex, { ...patch, locked: false });
    // Invalidate cached clip for that scene so execute() regenerates it.
    const currentPlan = (await this.get(jobId))?.plan;
    const scene = currentPlan?.scenes[sceneIndex];
    const checkpointKey = String(scene?.index ?? sceneIndex);
    const currentJob = await this.get(jobId);
    const archivedTake = this.archiveSceneTake(
      jobId,
      sceneIndex,
      checkpointKey,
      currentJob?.sceneStatus?.find((status) => status.index === sceneIndex),
    );
    if (archivedTake && currentJob?.sceneStatus) {
      await this.update(jobId, {
        sceneStatus: currentJob.sceneStatus.map((status) =>
          status.index === sceneIndex
            ? { ...status, archivedTakes: [...(status.archivedTakes ?? []), archivedTake].slice(-50) }
            : status,
        ),
      });
    }
    this.invalidateSceneCheckpoint(jobId, checkpointKey);
    await this.update(jobId, {
      state: "queued",
      stage: `重新生成第 ${sceneIndex + 1} 个镜头`,
      progress: 0,
      error: "",
      videoPath: null,
      reviewCutPath: null,
      reviewStatus: "pending",
      reviewNotes: null,
      reviewedAt: null,
      publishVideoPath: null,
      publishRendition: null,
      eval: null,
    });
    void this.execute(jobId).catch((err) => {
      void this.update(jobId, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
    return (await this.get(jobId))!;
  }

  async execute(jobId: string, options: { alreadyClaimed?: boolean } = {}): Promise<VideogenJobDTO | undefined> {
    const initial = await this.get(jobId);
    if (!initial) throw new Error(`videogen job not found: ${jobId}`);
    if (this.active.has(jobId) || initial.state === "done") return initial;
    if (!options.alreadyClaimed) {
      const claimed = await this.claim(jobId).catch(() => false);
      if (!claimed) return this.get(jobId);
    }
    this.active.add(jobId);
    this.startHeartbeat(jobId);
    const attemptRow = await this.db.get<{ attempts?: number }>(
      "SELECT attempts FROM videogen_jobs WHERE id = ?",
      [jobId],
    );
    const attempt = Number(attemptRow?.attempts ?? 0) + 1;
    await this.db.run("UPDATE videogen_jobs SET attempts = ? WHERE id = ?", [attempt, jobId]);
    let sceneStatus: VideogenSceneStatus[] = [];
    try {
      const adapter = this.registry.resolve(initial.adapterId);
      const preview = initial.plan.options.qualityMode === "preview";
      // Two-stage generation: every generation/compose runs on the 480p
      // review canvas. 720p is produced only by the reviewed upscale step.
      const REVIEW_RESOLUTION = 480;
      const dims = dimsFor(initial.plan.options.aspectRatio, REVIEW_RESOLUTION);
      const fps = (preview ? 24 : initial.plan.options.fps) as 24 | 30 | 60;
      const outDir = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`);
      this.storage.ensureDir(outDir);
      const hasComfy = new ComfyUiService().isEnabled();
      const hasImageApi = !isLocalOnly() && Boolean(readImageGenConfig());
      const fallbackWarnings: string[] = [];
      if (adapter.id === "local-compose" && !hasComfy && !hasImageApi) {
        fallbackWarnings.push("未检测到 ComfyUI/图像模型，已自动使用本地幻灯片模式生成成片（可配置 IMAGE_BASE_URL 或 ComfyUI 解锁 AI 电影画面）。");
      }
      const previousSceneStatus = new Map((initial.sceneStatus ?? []).map((item) => [item.index, item]));
      sceneStatus = (initial.plan.scenes || []).map((scene, index) => {
        const previous = previousSceneStatus.get(index);
        return {
          index,
          state: (scene.locked ? "locked" : "pending") as VideogenSceneStatus["state"],
          reviewStatus: previous?.reviewStatus ?? "pending",
          reviewNotes: previous?.reviewNotes,
          reviewedAt: previous?.reviewedAt,
          clipFingerprint: previous?.clipFingerprint,
          reviewFingerprint: previous?.reviewFingerprint,
          previewUrl: previous?.previewUrl,
          previewKind: previous?.previewKind,
        };
      });
      await this.update(jobId, {
        state: "running",
        progress: 0.01,
        stage: "锁定角色形象与场景",
        error: "",
        warnings: fallbackWarnings.length ? fallbackWarnings : undefined,
        sceneStatus,
        reviewStatus: "pending",
        reviewNotes: null,
        reviewedAt: null,
        videoPath: null,
        reviewCutPath: null,
        publishVideoPath: null,
        publishRendition: null,
      });
      const clips: VideogenClip[] = [];
      const count = initial.plan.scenes.length;
      // Resolve user-supplied key images ("/api/files/...", "uploads/...") to
      // absolute paths once, so every adapter can use them verbatim.
      await this.resolveSceneReferences(initial.plan, outDir);
      const preparation = adapter.prepare
        ? await adapter.prepare(initial.plan, { outDir, width: dims.width, height: dims.height, fps: fps })
        : undefined;
      let chainedFirstFrame: string | undefined;
      if (preparation?.warnings?.length) {
        await this.update(jobId, { warnings: preparation.warnings });
      }
      const checkpointPath = path.join(outDir, "clips.json");
      const checkpoint = readClipCheckpoint(checkpointPath);
      for (let index = 0; index < count; index += 1) {
        this.assertNotCancelled(jobId);
        const scene = initial.plan.scenes[index];
        const key = String(scene.index ?? index);
        const cached = checkpoint[key];
        if (cached?.mediaPath && await this.usableCheckpointClip(cached)) {
          clips.push(cached);
          chainedFirstFrame = await this.lastFrame(cached, outDir, index);
          sceneStatus[index] = runtimeSceneStatus(
            index,
            scene,
            cached,
            previousSceneStatus.get(index),
            this.scenePreview(jobId, cached),
          );
          sceneStatus[index].message = "reused";
          await this.update(jobId, { stage: `复用第 ${index + 1}/${count} 个镜头`, progress: ((index + 1) / count) * 0.5, sceneStatus: [...sceneStatus] });
          continue;
        }
        sceneStatus[index] = { index, state: "running" };
        await this.update(jobId, { stage: `第 ${index + 1}/${count} 个电影镜头与配音`, progress: (index / count) * 0.5, sceneStatus: [...sceneStatus] });
        const clip = await adapter.generateScene(scene, {
          outDir,
          width: dims.width,
          height: dims.height,
          fps,
          voiceId: initial.plan.options.ttsVoiceId ?? initial.plan.options.avatar?.voiceId ?? "default",
          continuity: initial.plan.continuityBible,
          previousVisualPrompt: index > 0 ? initial.plan.scenes[index - 1]?.visualPrompt : undefined,
          characterAnchors: preparation?.characterAnchors,
          chainedFirstFrame,
          presenter: initial.plan.options.presenter,
        });
        clips.push(clip);
        // 回写实测时长（TTS/视频探测结果），用于音画对齐与后续重排
        if (Number.isFinite(clip.durationSec) && clip.durationSec > 0) {
          initial.plan.scenes[index] = { ...initial.plan.scenes[index], durationSec: Number(clip.durationSec.toFixed(2)) };
        }
        chainedFirstFrame = await this.lastFrame(clip, outDir, index);
        checkpoint[key] = clip;
        writeClipCheckpoint(checkpointPath, checkpoint);
        sceneStatus[index] = runtimeSceneStatus(
          index,
          scene,
          clip,
          previousSceneStatus.get(index),
          this.scenePreview(jobId, clip),
          true,
        );
        await this.update(jobId, { progress: ((index + 1) / count) * 0.5, sceneStatus: [...sceneStatus] });
      }
      this.assertNotCancelled(jobId);
      initial.plan.options.resolution = REVIEW_RESOLUTION;
      initial.plan.estimatedDurationSec = initial.plan.scenes.reduce(
        (sum, scene) => sum + (Number(scene.durationSec) || 0),
        0,
      );
      await this.db.run(
        "UPDATE videogen_jobs SET plan = ?, updated_at = ? WHERE id = ?",
        [JSON.stringify(initial.plan), this.db.now(), jobId],
      );
      if (!areCurrentVideogenScenesApproved(sceneStatus, count)) {
        const approved = sceneStatus.filter(
          (status) =>
            status.reviewStatus === "approved" &&
            Boolean(status.clipFingerprint) &&
            status.reviewFingerprint === status.clipFingerprint,
        ).length;
        await this.update(jobId, {
          state: "awaiting_scene_review",
          stage: `逐镜审核 · ${approved}/${count} 镜通过`,
          progress: 0.5,
          sceneStatus: [...sceneStatus],
          error: "",
        });
        return await this.get(jobId);
      }
      await this.update(jobId, { stage: "合成电影成片", progress: 0.5 });
      const audioTracks = await this.resolveBgmTracks(initial.plan.options, outDir);
      const composeClips = clips.map((clip, index) => ({
        path: clip.mediaPath,
        audioPath: clip.audioPath,
        subtitle: clip.subtitle,
        durationSec: clip.durationSec,
        motion: initial.plan.scenes[index]?.motion,
        shotRole: initial.plan.scenes[index]?.shotRole,
        frames: clip.frames,
        still: typeof clip.kind_meta?.still === "string" ? clip.kind_meta.still : undefined,
        loop: clip.kind_meta?.loop === true,
      }));
      const pipOverlayRaw = initial.plan.options.presenter?.faceImage
        ? String(initial.plan.options.presenter.faceImage)
        : undefined;
      const pipOverlay = (() => {
        if (!pipOverlayRaw) return undefined;
        const raw = pipOverlayRaw.trim();
        if (!raw) return undefined;
        if (raw.startsWith("/api/files/")) {
          const dataDir = path.dirname(this.storage.uploadDir());
          const p = path.join(dataDir, raw.slice("/api/files/".length));
          return fs.existsSync(p) ? p : undefined;
        }
        if (path.isAbsolute(raw)) return fs.existsSync(raw) ? raw : undefined;
        const p = path.resolve(process.cwd(), raw);
        return fs.existsSync(p) ? p : undefined;
      })();
      const composePayload = {
        videogenJobId: jobId,
        clips: composeClips,
        width: dims.width,
        height: dims.height,
        fps,
        renderPlan: dims,
        outputFormat: "mp4",
        audioTracks,
        ...(pipOverlay ? { pipOverlay, pipPosition: initial.plan.options.presenter?.position ?? "right-bottom" } : {}),
      };
      // The final encode is expensive on CPU too: on resume, adopt the render
      // that was already queued/running/finished for exactly these inputs.
      // Media fingerprints change when a shot is regenerated in place.
      const composeSignature = createHash("sha1")
        .update(JSON.stringify({
          clips: clips.map((clip, index) => ({
            media: clipFingerprint(clip),
            subtitle: clip.subtitle ?? "",
            durationSec: clip.durationSec,
            motion: composeClips[index]?.motion ?? "",
            shotRole: composeClips[index]?.shotRole ?? "",
            loop: clip.kind_meta?.loop === true,
          })),
          audioTracks: audioTracks.map((track) => ({
            file: mediaFingerprint(track.fileRef),
            volume: track.volume,
            delaySec: track.delaySec,
            loop: track.loop,
            role: track.role,
          })),
          width: dims.width,
          height: dims.height,
          fps,
          outputFormat: "mp4",
          pipOverlay: pipOverlay ? mediaFingerprint(pipOverlay) : "",
          pipPosition: initial.plan.options.presenter?.position ?? "",
        }))
        .digest("hex");
      let render = await this.render.findReusableVideogenCompose(jobId, composeSignature);
      if (render?.state === "done") {
        const finished = render.outputUrl
          ? path.join(this.storage.jobsDir(), path.basename(render.outputUrl))
          : "";
        if (!finished || !fs.existsSync(finished)) render = undefined;
      }
      if (!render) {
        render = await this.render.create("videogen-compose", { ...composePayload, renderSignature: composeSignature });
        // A re-generated scene changes the inputs; stop the previous encode.
        await this.render.supersedeVideogenComposes(jobId, render.id);
      }
      this.assertNotCancelled(jobId);
      for (;;) {
        if (this.cancelled.has(jobId)) {
          try { await this.render.cancelByVideogenJob(jobId); } catch { /* best-effort */ }
          this.assertNotCancelled(jobId);
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        const row = await this.render.get(render.id);
        if (!row) throw new Error(`合成任务丢失: ${render.id}`);
        if (this.cancelled.has(jobId) || row.state === "cancelled") {
          try { await this.render.cancelByVideogenJob(jobId); } catch { /* best-effort */ }
          this.assertNotCancelled(jobId);
          throw new Error(row.error || "用户已中断生成");
        }
        if (row.state === "failed") throw new Error(row.error || "FFmpeg 合成失败");
        await this.update(jobId, { stage: "合成电影成片", progress: Math.min(0.98, 0.5 + row.progress * 0.48) });
        if (row.state === "done") {
          this.assertNotCancelled(jobId);
          if (!row.outputUrl) throw new Error("合成完成但缺少输出地址");
          const filename = path.basename(row.outputUrl);
          const outputPath = path.join(this.storage.jobsDir(), filename);
          const durationSec = await probeVideoDurationUse(this.settings.settings.ffprobePath || "ffprobe", outputPath);
          const warnings: string[] = [
            ...fallbackWarnings,
            ...(preparation?.warnings ?? []),
            ...(row.warnings ?? []),
          ];
          for (const clip of clips) {
            for (const list of [clip.kind_meta?.imageWarnings, clip.kind_meta?.warnings]) {
              if (!Array.isArray(list)) continue;
              for (const item of list) {
                if (typeof item === "string" && item && !warnings.includes(item)) warnings.push(item);
              }
            }
          }
          if (clips.some((clip) => clip.placeholder)) {
            warnings.push("部分场景未使用电影级画面（电影引擎未配置图像模型或生成失败）");
          }
          const engines = new Set(clips.map((clip) => String(clip.kind_meta?.engine ?? "")));
          const hasFastmetal = engines.has("fastmetal-t2v");
          if (clips.length > 1 && hasFastmetal && !engines.has("comfyui-flf2v")) {
            warnings.push("FastMetal T2V 不读取上一镜末帧：镜头间为独立生成画面；需要像素级首尾帧衔接时由 ComfyUI FLF2V 兜底");
          } else if (clips.length > 1 && !engines.has("comfyui-flf2v")) {
            warnings.push("未启用首尾帧视频模型：镜头间以分镜图保证连续性；配置 ComfyUI FLF2V 工作流可实现末帧接首帧无缝衔接");
          }
          const tts = selectPreferredTts(this.ttsRegistry.list());
          if (tts.id === "mock") {
            warnings.push("未配置语音合成服务，旁白为离线测试音（mock TTS）");
          }

          // ---- Automatic post-generation quality self-check ----
          this.update(jobId, { stage: "质量自检 · eval", progress: 0.99 });
          let evalReport: VideoEvalReport | undefined;
          try {
            evalReport = await this.evaluator.evaluate(outputPath, initial.plan, outDir);
          } catch (err) {
            warnings.push(`质量自检失败: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
          }
          if (evalReport && !evalReport.passed) {
            warnings.push(`质量自检未通过（${evalReport.score} 分）：${evalReport.issues[0] ?? "画面质量不足"}`);
          }
          const stage = evalReport
            ? `完成 · 质量 ${evalReport.score} 分${evalReport.passed ? " · 通过" : " · 待优化"}`
            : warnings.length ? `完成 · ${warnings.length} 项降级提示` : "完成";
          // 持久化回写后的计划（实测时长）与总时长；成片是 480p 审片版
          initial.plan.options.resolution = REVIEW_RESOLUTION;
          initial.plan.estimatedDurationSec = initial.plan.scenes.reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0);
          await this.db.run("UPDATE videogen_jobs SET plan = ?, updated_at = ? WHERE id = ?", [JSON.stringify(initial.plan), this.db.now(), jobId]);
          await this.update(jobId, {
            state: "done",
            progress: 1,
            stage: `${stage} · 480p 审片版`,
            durationSec,
            videoPath: `jobs/${filename}`,
            reviewCutPath: `jobs/${filename}`,
            reviewStatus: "pending",
            reviewNotes: null,
            reviewedAt: null,
            publishVideoPath: null,
            publishRendition: null,
            warnings,
            eval: evalReport,
            sceneStatus: [...sceneStatus],
            error: "",
          });
          break;
        }
      }
      this.cancelled.delete(jobId);
      return await this.get(jobId);
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      const isCancelled = this.cancelled.has(jobId) || (err as { cancelled?: boolean })?.cancelled === true || /用户已中断生成/.test(msg);
      if (isCancelled) {
        this.cancelled.delete(jobId);
        await this.update(jobId, { state: "cancelled", stage: "已中断（可继续）", error: "用户已中断生成" }).catch(() => undefined);
        return (await this.get(jobId)) ?? undefined;
      }
      const job = await this.get(jobId);
      const ss = (job?.sceneStatus ?? []).map((s) => s.state === "running" ? { ...s, state: "failed" as const, message: msg.slice(0, 200) } : s);
      if (isTransientVideogenError(msg) && attempt < MAX_VIDEO_AUTO_RESUME) {
        // Sleep/wake or a child-process blip: keep the job queued so a timer
        // (or resumeAfterRestart after a crash) continues from clips.json.
        const delay = Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
        await this.update(jobId, {
          state: "queued",
          stage: `中断，${Math.round(delay / 1000)} 秒后自动续跑（${attempt}/${MAX_VIDEO_AUTO_RESUME}）`,
          error: msg,
          sceneStatus: ss,
        });
        setTimeout(() => {
          void this.get(jobId).then((next) => {
            if (next?.state === "queued") void this.start(jobId);
          });
        }, delay);
      } else {
        await this.update(jobId, { state: "failed", stage: "失败", error: msg, sceneStatus: ss });
      }
      return await this.get(jobId);
    } finally {
      this.stopHeartbeat(jobId);
      this.active.delete(jobId);
    }
  }

  /**
   * A cached clip is only reusable when it really contains a decodable video
   * stream. ffmpeg can exit 0 while writing a streamless MP4 (for example when
   * the still used for frame interpolation was a JPEG mislabeled as .png), and
   * such a file poisons the final concat with "matches no streams".
   */
  private scenePreview(
    jobId: string,
    clip: VideogenClip,
  ): { url: string; kind: "video" | "image" } | undefined {
    if (!clip.mediaPath) return undefined;
    try {
      const outDir = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`);
      const realOutDir = fs.realpathSync(outDir);
      const realMediaPath = fs.realpathSync(clip.mediaPath);
      const withinJob = path.relative(realOutDir, realMediaPath);
      if (!withinJob || withinJob.startsWith("..") || path.isAbsolute(withinJob)) return undefined;
      if (!fs.statSync(realMediaPath).isFile()) return undefined;
      const ext = path.extname(realMediaPath).toLowerCase();
      const videoExts = new Set([".mp4", ".mov", ".webm", ".m4v"]);
      const imageExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
      if (clip.kind === "video" && !videoExts.has(ext)) return undefined;
      if (clip.kind === "image" && !imageExts.has(ext)) return undefined;
      const dataDir = fs.realpathSync(path.dirname(this.storage.uploadDir()));
      const relative = path.relative(dataDir, realMediaPath);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
      const urlPath = relative.split(path.sep).map((part) => encodeURIComponent(part)).join("/");
      return { url: `/api/files/${urlPath}`, kind: clip.kind };
    } catch {
      return undefined;
    }
  }

  private async usableCheckpointClip(clip: VideogenClip): Promise<boolean> {
    const mediaPath = clip.mediaPath;
    if (!mediaPath || !fs.existsSync(mediaPath)) return false;
    if (fs.statSync(mediaPath).size === 0) return false;
    if (clip.kind !== "video") return true;
    return hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", mediaPath);
  }

  /**
   * Grab the final frame of a finished clip. Feeding it to the next shot as
   * `chainedFirstFrame` is what makes consecutive clips join without a cut.
   * Never returns a black frame: a fade-to-black tail would otherwise turn the
   * next shot black as well. Cached clips reuse the deterministic filename.
   */
  private async lastFrame(
    clip: VideogenClip,
    outDir: string,
    index: number,
  ): Promise<string | undefined> {
    const ffmpeg = this.settings.settings.ffmpegPath;
    const existing = clip.kind_meta?.lastFrame;
    if (typeof existing === "string" && fs.existsSync(existing) && !(await isBlackMedia(ffmpeg, existing))) {
      return existing;
    }
    if (!clip.mediaPath || !fs.existsSync(clip.mediaPath)) return undefined;
    if (clip.kind !== "video") {
      return (await isBlackMedia(ffmpeg, clip.mediaPath)) ? undefined : clip.mediaPath;
    }
    const frame = path.join(outDir, `clip-${index}-last.png`);
    if (fs.existsSync(frame) && !(await isBlackMedia(ffmpeg, frame))) return frame;
    return extractLastUsableFrame({ ffmpeg, clipPath: clip.mediaPath, output: frame });
  }

  /**
   * Resolve scene-level key image references to absolute local paths. The plan
   * may arrive from the UI/agent with "/api/files/...", "uploads/..." or an
   * http(s) URL; adapters only know how to read local files.
   */
  private async resolveSceneReferences(plan: VideogenPlan, outDir: string): Promise<void> {
    const presenter = plan.options?.presenter;
    if (presenter?.faceImage) {
      try {
        const resolved = await this.resolveMediaRef(presenter.faceImage, outDir, "presenter-face");
        if (resolved) presenter.faceImage = resolved;
      } catch { /* keep the original; the renderer falls back to a placeholder card */ }
    }
    for (const [index, scene] of (plan.scenes ?? []).entries()) {
      for (const key of ["referenceImage", "mediaAssetRef"] as const) {
        const ref = String(scene[key] ?? "").trim();
        if (!ref) continue;
        try {
          const resolved = await this.resolveMediaRef(ref, outDir, `scene-${index}-${key}`);
          if (resolved) scene[key] = resolved;
        } catch { /* keep the original; the adapter reports it as unusable */ }
      }
      const shotRef = String(scene.shotSpec?.referenceImage ?? "").trim();
      if (shotRef && scene.shotSpec) {
        try {
          const resolved = await this.resolveMediaRef(shotRef, outDir, `scene-${index}-shot-ref`);
          if (resolved) scene.shotSpec.referenceImage = resolved;
        } catch { /* ignore */ }
      }
    }
  }

  /** Resolve plan BGM into render audioTracks. Supports data-file refs, absolute paths, and http(s) URLs. */
  private async resolveBgmTracks(
    options: VideogenPlan["options"],
    outDir: string,
  ): Promise<Array<{ fileRef: string; volume: number; delaySec: number; loop: boolean; role: "bgm" }>> {
    const ref = String(options.bgmRef ?? "").trim();
    if (!ref) return [];
    const volume = Math.max(0, Math.min(1, Number(options.bgmVolume ?? 0.18) || 0.18));
    try {
      // Support mood names (calm/uplifting/cinematic) as royalty-free procedural BGM.
      const moods = new Set(["calm","uplifting","cinematic"]);
      let fileRef: string | undefined;
      if (moods.has(ref)) {
        const { resolveBgm } = await import("./bgm-assets");
        fileRef = await resolveBgm(ref, outDir, 120);
      } else {
        fileRef = (await this.resolveMediaRef(ref, outDir, "bgm")) ?? undefined;
      }
      if (!fileRef) return [];
      return [{ fileRef, volume, delaySec: 0, loop: true, role: "bgm" }];
    } catch {
      return [];
    }
  }

  private async resolveMediaRef(ref: string, outDir: string, basename: string): Promise<string | null> {
    if (/^https?:\/\//i.test(ref)) {
      if (isLocalOnly()) throw new Error("纯本地模式禁止下载远程 BGM");
      const res = await fetch(ref, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`BGM 下载失败: ${res.status}`);
      const ext = path.extname(new URL(ref).pathname) || ".mp3";
      const dest = path.join(outDir, `${basename}${ext}`);
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      return dest;
    }
    if (ref.startsWith("/api/files/")) {
      const rel = ref.replace(/^\/api\/files\//, "");
      return this.storage.resolveDataFile(rel) ?? this.storage.resolveDataFile(`uploads/${rel}`);
    }
    if (path.isAbsolute(ref) && fs.existsSync(ref)) return ref;
    return this.storage.resolveDataFile(ref) ?? this.storage.resolveDataFile(`uploads/${ref}`) ?? (fs.existsSync(ref) ? ref : null);
  }
}
