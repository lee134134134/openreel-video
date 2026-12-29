import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { StorageService } from "../storage/storage.service";

export interface RenderJobRow {
  id: string;
  kind: string;
  state: string;
  progress: number;
  stage?: string | null;
  error?: string | null;
  outputFormat: string;
  outputUrl?: string | null;
  /** Non-fatal notices from ffmpeg execution (e.g. subtitles skipped). */
  warnings?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RenderQueuePort {
  enqueue(id: string): void;
  cancel?(id: string): boolean | Promise<boolean>;
}

@Injectable()
export class RenderService {
  private readonly logger = new Logger(RenderService.name);
  private queue?: RenderQueuePort;

  constructor(
    private readonly db: DatabaseService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  setQueue(queue: RenderQueuePort): void {
    this.queue = queue;
  }

  async create(kind: string, payload: Record<string, unknown>): Promise<RenderJobRow> {
    const id = crypto.randomUUID();
    const now = this.db.now();
    const outputFormat = payload.outputFormat === "webm" ? "webm" : "mp4";
    await this.db.run(
      "INSERT INTO render_jobs (id, kind, state, progress, stage, error, output_format, output_url, input_files, transcode_options, videogen_job_id, log_tail, created_at, updated_at) VALUES (?, ?, 'queued', 0, '等待渲染', NULL, ?, NULL, ?, ?, ?, NULL, ?, ?)",
      [
        id,
        kind,
        outputFormat,
        JSON.stringify(payload.inputFiles ?? []),
        // The scaffold column is retained as the JSON payload store; no migration needed.
        JSON.stringify(payload),
        payload.videogenJobId == null ? null : String(payload.videogenJobId),
        now,
        now,
      ],
    );
    const row = (await this.get(id))!;
    this.queue?.enqueue(id);
    return row;
  }

  async get(id: string): Promise<RenderJobRow | undefined> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM render_jobs WHERE id = ?", [id]);
    if (!row) return undefined;
    return {
      id: String(row.id),
      kind: String(row.kind),
      state: String(row.state),
      progress: Number(row.progress),
      stage: row.stage ? String(row.stage) : undefined,
      error: row.error ? String(row.error) : undefined,
      outputFormat: String(row.output_format),
      outputUrl: row.output_url ? String(row.output_url) : undefined,
      warnings: (() => {
        if (!row.warnings) return undefined;
        try {
          const parsed = JSON.parse(String(row.warnings));
          return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : undefined;
        } catch {
          return undefined;
        }
      })(),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  async payload(id: string): Promise<Record<string, unknown>> {
    const row = await this.db.get<{ transcode_options?: string | null }>(
      "SELECT transcode_options FROM render_jobs WHERE id = ?",
      [id],
    );
    if (!row) throw new Error(`render job not found: ${id}`);
    try {
      return JSON.parse(String(row.transcode_options ?? "{}")) as Record<string, unknown>;
    } catch {
      throw new Error(`render job ${id} has invalid payload`);
    }
  }

  async list(): Promise<RenderJobRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id FROM render_jobs ORDER BY created_at DESC LIMIT 100",
    );
    const jobs = await Promise.all(rows.map((row) => this.get(String(row.id))));
    return jobs.filter((job): job is RenderJobRow => Boolean(job));
  }

  async listRecoverable(): Promise<RenderJobRow[]> {
    const rows = await this.db.query<{ id: string }>(
      "SELECT id FROM render_jobs WHERE state IN ('queued', 'running') ORDER BY created_at ASC",
    );
    const jobs = await Promise.all(rows.map((row) => this.get(row.id)));
    return jobs.filter((job): job is RenderJobRow => Boolean(job));
  }

  /** Jobs which may be claimed by a worker now; live leases stay owned by their current worker. */
  async listClaimable(): Promise<RenderJobRow[]> {
    const now = this.db.now();
    const rows = await this.db.query<{ id: string }>(
      "SELECT id FROM render_jobs WHERE state = 'queued' OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) ORDER BY created_at ASC",
      [now],
    );
    const jobs = await Promise.all(rows.map((row) => this.get(row.id)));
    return jobs.filter((job): job is RenderJobRow => Boolean(job));
  }

  /**
   * Atomically claim a queued job or take over a job whose worker lease expired.
   * The conditional UPDATE is the cross-process arbiter; callers must not execute
   * unless this method returns a row.
   */
  async claim(id: string, owner: string, leaseMs: number): Promise<RenderJobRow | undefined> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + Math.max(1, leaseMs)).toISOString();
    const result = await this.db.run(
      "UPDATE render_jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?, stage = '正在领取渲染任务', error = NULL, updated_at = ? WHERE id = ? AND (state = 'queued' OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))",
      [owner, expiresAt, now, id, now],
    );
    return result.changes > 0 ? this.get(id) : undefined;
  }

  async renewLease(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + Math.max(1, leaseMs)).toISOString();
    const result = await this.db.run(
      "UPDATE render_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND state = 'running'",
      [expiresAt, now, id, owner],
    );
    return result.changes > 0;
  }

  /** Release a claim after graceful shutdown so another process can resume promptly. */
  async releaseClaim(id: string, owner: string): Promise<boolean> {
    const result = await this.db.run(
      "UPDATE render_jobs SET state = 'queued', stage = '服务关闭后等待恢复', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND state = 'running'",
      [this.db.now(), id, owner],
    );
    return result.changes > 0;
  }

  /** Update only while this worker still owns the live job lease. */
  async updateClaimed(
    id: string,
    owner: string,
    patch: Partial<{ state: string; progress: number; stage: string; error: string; outputUrl: string; logTail: string; warnings: string[] }>,
  ): Promise<boolean> {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.progress !== undefined) { sets.push("progress = ?"); values.push(patch.progress); }
    if (patch.stage !== undefined) { sets.push("stage = ?"); values.push(patch.stage); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.outputUrl !== undefined) { sets.push("output_url = ?"); values.push(patch.outputUrl); }
    if (patch.logTail !== undefined) { sets.push("log_tail = ?"); values.push(patch.logTail); }
    if (patch.warnings !== undefined) { sets.push("warnings = ?"); values.push(JSON.stringify(patch.warnings)); }
    if (!sets.length) return false;
    if (["done", "failed", "cancelled"].includes(patch.state ?? "")) {
      sets.push("lease_owner = NULL", "lease_expires_at = NULL");
    }
    sets.push("updated_at = ?");
    values.push(this.db.now(), id, owner);
    const result = await this.db.run(
      `UPDATE render_jobs SET ${sets.join(", ")} WHERE id = ? AND lease_owner = ? AND state = 'running'`,
      values,
    );
    return result.changes > 0;
  }

  /**
   * Find an existing compose render for the same video job whose inputs match
   * `signature`. After a server restart the old render job is requeued by the
   * render queue; reusing it avoids a second full FFmpeg encode.
   */
  async findReusableVideogenCompose(videogenJobId: string, signature: string): Promise<RenderJobRow | undefined> {
    let rows: Array<{ id?: string }> = [];
    try {
      rows = await this.db.query<{ id?: string }>(
        "SELECT id FROM render_jobs WHERE videogen_job_id = ? AND state IN ('queued', 'running', 'done') ORDER BY created_at DESC",
        [videogenJobId],
      );
    } catch {
      return undefined;
    }
    for (const row of rows) {
      const id = String(row.id ?? "");
      if (!id) continue;
      try {
        if ((await this.payload(id)).renderSignature === signature) return this.get(id);
      } catch {
        // A malformed payload can never be resumed safely.
      }
    }
    return undefined;
  }

  /**
   * Cancel older queued/running composes for the same video job after a scene
   * was regenerated (their inputs changed), so two FFmpeg encodes never compete.
   */
  async supersedeVideogenComposes(videogenJobId: string, keepId: string): Promise<void> {
    let rows: Array<{ id?: string }> = [];
    try {
      rows = await this.db.query<{ id?: string }>(
        "SELECT id FROM render_jobs WHERE videogen_job_id = ? AND state IN ('queued', 'running') AND id <> ?",
        [videogenJobId, keepId],
      );
    } catch {
      return;
    }
    for (const row of rows) {
      if (row.id) await this.queue?.cancel?.(String(row.id));
    }
  }

  /** Cancel queued/running render jobs owned by a videogen job (used for user interrupt). */
  async cancelByVideogenJob(videogenJobId: string): Promise<number> {
    let rows: Array<{ id?: string }> = [];
    try {
      rows = await this.db.query<{ id?: string }>(
        "SELECT id FROM render_jobs WHERE videogen_job_id = ? AND state IN ('queued', 'running')",
        [videogenJobId],
      );
    } catch {
      return 0;
    }
    let cancelled = 0;
    for (const row of rows) {
      if (!row.id) continue;
      try {
        const ok = await this.queue?.cancel?.(String(row.id));
        if (ok !== false) cancelled += 1;
      } catch {
        // best-effort: DB state will still be reconciled by queue/render update
      }
    }
    return cancelled;
  }

  async update(
    id: string,
    patch: Partial<{ state: string; progress: number; stage: string; error: string; outputUrl: string; logTail: string; warnings: string[] }>,
  ): Promise<void> {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.progress !== undefined) { sets.push("progress = ?"); values.push(patch.progress); }
    if (patch.stage !== undefined) { sets.push("stage = ?"); values.push(patch.stage); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.outputUrl !== undefined) { sets.push("output_url = ?"); values.push(patch.outputUrl); }
    if (patch.logTail !== undefined) { sets.push("log_tail = ?"); values.push(patch.logTail); }
    if (patch.warnings !== undefined) { sets.push("warnings = ?"); values.push(JSON.stringify(patch.warnings)); }
    if (!sets.length) return;
    if (["done", "failed", "cancelled"].includes(patch.state ?? "")) {
      sets.push("lease_owner = NULL", "lease_expires_at = NULL");
    }
    sets.push("updated_at = ?");
    values.push(this.db.now(), id);
    await this.db.run(`UPDATE render_jobs SET ${sets.join(", ")} WHERE id = ?`, values);
  }

  async probeVersion(): Promise<string | null> {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve) => {
      execFile(this.settings.settings.ffmpegPath, ["-version"], { timeout: 6000 }, (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout).split("\n")[0] ?? null);
      });
    });
  }

  outputPath(id: string, format: string): string {
    return `${this.storage.jobsDir()}/${id}.${format === "webm" ? "webm" : "mp4"}`;
  }
}
