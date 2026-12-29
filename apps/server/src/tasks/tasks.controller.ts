import { Controller, Get, Query } from "@nestjs/common";
import { VideogenService } from "../videogen/videogen.service";
import { RenderService } from "../render/render.service";
import { PublishStateService } from "../publish/publish-state.service";
import { DatabaseService } from "../database/database.module";

type TaskDomain = "videogen" | "render" | "publish" | "tts";
type UnifiedTaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

interface TtsSegmentTaskTarget {
  type: "tts-segment";
  segmentId: string;
  sourceRevision?: string;
  takeId?: string;
}

interface PublishRecordTaskTarget {
  type: "publish-record";
  recordId: string;
}

interface VideogenSceneTaskTarget {
  type: "videogen-scene";
  jobId: string;
  sceneIndex: number;
}

interface RenderJobTaskTarget {
  type: "render-job";
  jobId: string;
}

type TaskTarget = TtsSegmentTaskTarget | PublishRecordTaskTarget | VideogenSceneTaskTarget | RenderJobTaskTarget;

interface UnifiedTask {
  id: string;
  /** Stable derived cross-workflow locator (deterministic from domain + id). Not a DB primary key. */
  creativeTaskId: string;
  domain: TaskDomain;
  kind: string;
  /** Backward-compatible alias for older consumers. */
  state: UnifiedTaskStatus;
  status: UnifiedTaskStatus;
  sourceStatus: string;
  progress: number | null;
  stage?: string;
  title: string;
  projectId?: string;
  /** Domain-level locator for supported workflows (TTS segment, publish record). */
  target?: TaskTarget;
  detailUrl: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  availableActions: string[];
}

function normalizeStatus(domain: TaskDomain, raw: string): UnifiedTaskStatus {
  const value = raw.toLowerCase();
  if (domain === "publish") {
    if (value === "published" || value === "succeeded" || value === "success") return "succeeded";
    if (value === "failed" || value === "error") return "failed";
    if (value === "cancelled" || value === "canceled") return "cancelled";
    if (value === "running" || value === "processing") return "running";
    return "queued";
  }
  if (value === "done" || value === "succeeded" || value === "success" || value === "completed") return "succeeded";
  if (value === "failed" || value === "error") return "failed";
  if (value === "cancelled" || value === "canceled") return "cancelled";
  if (value === "running" || value === "processing") return "running";
  return "queued";
}

function normalizeProgress(status: UnifiedTaskStatus, raw: unknown): number | null {
  if (status === "succeeded") return 1;
  if (status === "failed" || status === "cancelled") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < 0) return 0;
  if (raw > 1) return 1;
  return raw;
}

function parseLimit(value: string | undefined, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), 200);
}

@Controller("tasks")
export class TasksController {
  constructor(
    private readonly videogen: VideogenService,
    private readonly render: RenderService,
    private readonly publish: PublishStateService,
    private readonly db: DatabaseService,
  ) {}

  @Get()
  async list(
    @Query("domain") domain?: string,
    @Query("status") status?: string,
    @Query("projectId") projectId?: string,
    @Query("limit") limitRaw?: string,
    @Query("cursor") cursor?: string,
  ): Promise<{ items: UnifiedTask[]; nextCursor: string | null }> {
    const limit = parseLimit(limitRaw, 50);
    const domainFilter = (domain ?? "").trim().toLowerCase();
    const statusFilter = (status ?? "").trim().toLowerCase();
    const projectFilter = (projectId ?? "").trim();
    const cursorMs = cursor ? Date.parse(cursor) : NaN;

    const [videogenJobs, renderJobs, publishRecords, ttsJobs] = await Promise.all([
      this.videogen.list(),
      this.render.list().catch(() => []),
      this.publish.listRecords().catch(() => []),
      this.listTtsJobs().catch(() => []),
    ]);

    const videogen: UnifiedTask[] = videogenJobs.map((j) => {
      const sourceStatus = String(j.state ?? "queued");
      const normalized = normalizeStatus("videogen", sourceStatus);
      const sceneTarget = videogenSceneTarget(j);
      return {
        id: j.id,
        creativeTaskId: creativeTaskId("videogen", j.id),
        domain: "videogen",
        kind: "videogen",
        state: normalized,
        status: normalized,
        sourceStatus,
        progress: normalizeProgress(normalized, j.progress),
        stage: j.stage,
        title: j.plan?.options?.title ?? j.id,
        projectId: (j as any).projectId ?? undefined,
        target: sceneTarget,
        detailUrl: `/api/videogen/jobs/${encodeURIComponent(j.id)}`,
        createdAt: String(j.createdAt),
        updatedAt: String(j.updatedAt),
        startedAt: (j as any).startedAt ?? null,
        finishedAt: (j as any).finishedAt ?? null,
        error: j.error ?? null,
        availableActions: normalized === "running" || normalized === "queued" ? ["cancel"] : ["retry"],
      };
    });

    const render: UnifiedTask[] = renderJobs.map((j: any) => {
      const sourceStatus = String(j.state ?? "queued");
      const normalized = normalizeStatus("render", sourceStatus);
      const id = String(j.id);
      return {
        id,
        creativeTaskId: creativeTaskId("render", id),
        domain: "render",
        kind: String(j.kind ?? "render"),
        state: normalized,
        status: normalized,
        sourceStatus,
        progress: normalizeProgress(normalized, j.progress),
        stage: j.stage ?? undefined,
        title: String(j.kind ?? j.id),
        projectId: j.projectId ? String(j.projectId) : undefined,
        target: { type: "render-job", jobId: id },
        detailUrl: `/api/render/jobs/${encodeURIComponent(id)}`,
        createdAt: String(j.createdAt),
        updatedAt: String(j.updatedAt),
        startedAt: j.startedAt ?? null,
        finishedAt: j.finishedAt ?? null,
        error: j.error ?? null,
        availableActions: normalized === "running" || normalized === "queued" ? [] : ["retry"],
      };
    });

    const publish: UnifiedTask[] = publishRecords.map((r) => {
      const sourceStatus = String(r.state ?? "unknown");
      const normalized = normalizeStatus("publish", sourceStatus);
      const progress = normalizeProgress(normalized, undefined);
      return {
        id: r.id,
        creativeTaskId: creativeTaskId("publish", r.id),
        domain: "publish",
        kind: "publish",
        state: normalized,
        status: normalized,
        sourceStatus,
        // Publish adapters do not report real percentage; keep unknown unless terminal success.
        progress,
        stage: sourceStatus,
        title: r.title,
        projectId: projectIdFromPublishAudit(r.audit),
        target: { type: "publish-record", recordId: r.id },
        detailUrl: `/api/publish/records/${encodeURIComponent(r.id)}`,
        createdAt: String(r.createdAt),
        updatedAt: String(r.updatedAt),
        startedAt: null,
        finishedAt: normalized === "succeeded" || normalized === "failed" || normalized === "cancelled" ? String(r.updatedAt) : null,
        error: r.error ?? null,
        availableActions: normalized === "failed" ? ["retry"] : [],
      };
    });

    const items = [...videogen, ...render, ...publish, ...ttsJobs]
      .filter((item) => (domainFilter ? item.domain === domainFilter : true))
      .filter((item) => (statusFilter ? item.status === statusFilter : true))
      .filter((item) => (projectFilter ? item.projectId === projectFilter : true))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const paged = Number.isFinite(cursorMs)
      ? items.filter((item) => Date.parse(item.updatedAt) < cursorMs)
      : items;
    const sliced = paged.slice(0, limit);
    const nextCursor = paged.length > limit ? sliced[sliced.length - 1]?.updatedAt ?? null : null;
    return { items: sliced, nextCursor };
  }

  private async listTtsJobs(): Promise<UnifiedTask[]> {
    try {
      const rows = await this.db.query<{ record?: string }>(
        "SELECT record FROM tts_jobs ORDER BY updated_at DESC LIMIT 200",
      );
      const items: UnifiedTask[] = [];
      for (const row of rows) {
        if (!row.record) continue;
        try {
          const job = JSON.parse(String(row.record)) as Record<string, any>;
          const id = String(job.id ?? "");
          if (!id) continue;
          const sourceStatus = String(job.status ?? "queued");
          const normalized = normalizeStatus("tts", sourceStatus);
          const createdAt = new Date(Number(job.createdAt ?? Date.now())).toISOString();
          const updatedAt = new Date(Number(job.finishedAt ?? job.startedAt ?? job.createdAt ?? Date.now())).toISOString();
          items.push({
            id,
            creativeTaskId: creativeTaskId("tts", id),
            domain: "tts",
            kind: "tts",
            state: normalized,
            status: normalized,
            sourceStatus,
            progress: normalizeProgress(normalized, job.progress),
            stage: job.chunkTotal ? `${job.chunkDone ?? 0}/${job.chunkTotal}` : sourceStatus,
            title: `TTS ${id.slice(0, 8)}`,
            projectId: job.projectId ? String(job.projectId) : undefined,
            target: ttsTaskTarget(job.input),
            detailUrl: `/api/tts/jobs/${encodeURIComponent(id)}`,
            createdAt,
            updatedAt,
            startedAt: job.startedAt ? new Date(Number(job.startedAt)).toISOString() : null,
            finishedAt: job.finishedAt ? new Date(Number(job.finishedAt)).toISOString() : null,
            error: job.error ? String(job.error) : null,
            availableActions: [
              ...(normalized === "running" || normalized === "queued" ? ["cancel"] : []),
              ...(normalized === "failed" || normalized === "cancelled" ? ["retry"] : []),
            ],
          });
        } catch {
          // skip malformed row
        }
      }
      return items;
    } catch {
      return [];
    }
  }
}

function creativeTaskId(domain: TaskDomain, id: string): string {
  return `creative:${domain}:${id}`;
}

function videogenSceneTarget(job: any): VideogenSceneTaskTarget | undefined {
  const id = String(job?.id ?? "").trim();
  if (!id) return undefined;
  const scenes = Array.isArray(job?.plan?.scenes) ? job.plan.scenes : [];
  const statuses = Array.isArray(job?.sceneStatus) ? job.sceneStatus : [];
  const firstActionable = statuses.find((s: any) => s && s.reviewStatus !== "approved");
  const rawIndex = typeof firstActionable?.index === "number" ? firstActionable.index : 0;
  const sceneIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < Math.max(scenes.length, 1) ? rawIndex : 0;
  if (scenes.length === 0 && statuses.length === 0) return { type: "videogen-scene", jobId: id, sceneIndex: 0 };
  return { type: "videogen-scene", jobId: id, sceneIndex };
}

function ttsTaskTarget(input: unknown): TtsSegmentTaskTarget | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const segmentId = safeTaskIdentity(record.segmentId);
  if (!segmentId) return undefined;
  const sourceRevision = safeTaskIdentity(record.sourceRevision);
  const takeId = safeTaskIdentity(record.takeId);
  return {
    type: "tts-segment",
    segmentId,
    ...(sourceRevision ? { sourceRevision } : {}),
    ...(takeId ? { takeId } : {}),
  };
}

function safeTaskIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const identity = value.trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(identity) ? identity : undefined;
}

function projectIdFromPublishAudit(audit: unknown): string | undefined {
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) return undefined;
  const request = (audit as Record<string, unknown>).request;
  if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
  const projectId = (request as Record<string, unknown>).projectId;
  return typeof projectId === "string" && projectId.trim() ? projectId.trim() : undefined;
}
