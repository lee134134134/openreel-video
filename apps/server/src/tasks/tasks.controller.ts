import { Controller, Get, Query } from "@nestjs/common";
import { VideogenService } from "../videogen/videogen.service";
import { RenderService } from "../render/render.service";
import { PublishStateService } from "../publish/publish-state.service";
import { DatabaseService } from "../database/database.module";

type TaskDomain = "videogen" | "render" | "publish" | "tts";
type UnifiedTaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

interface UnifiedTask {
  id: string;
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
      return {
        id: j.id,
        domain: "videogen",
        kind: "videogen",
        state: normalized,
        status: normalized,
        sourceStatus,
        progress: normalizeProgress(normalized, j.progress),
        stage: j.stage,
        title: j.plan?.options?.title ?? j.id,
        projectId: (j as any).projectId ?? undefined,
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
      return {
        id: String(j.id),
        domain: "render",
        kind: String(j.kind ?? "render"),
        state: normalized,
        status: normalized,
        sourceStatus,
        progress: normalizeProgress(normalized, j.progress),
        stage: j.stage ?? undefined,
        title: String(j.kind ?? j.id),
        projectId: j.projectId ? String(j.projectId) : undefined,
        detailUrl: `/api/render/jobs/${encodeURIComponent(String(j.id))}`,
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
        domain: "publish",
        kind: "publish",
        state: normalized,
        status: normalized,
        sourceStatus,
        // Publish adapters do not report real percentage; keep unknown unless terminal success.
        progress,
        stage: sourceStatus,
        title: r.title,
        projectId: undefined,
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
            domain: "tts",
            kind: "tts",
            state: normalized,
            status: normalized,
            sourceStatus,
            progress: normalizeProgress(normalized, job.progress),
            stage: job.chunkTotal ? `${job.chunkDone ?? 0}/${job.chunkTotal}` : sourceStatus,
            title: `TTS ${id.slice(0, 8)}`,
            projectId: job.projectId ? String(job.projectId) : undefined,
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
