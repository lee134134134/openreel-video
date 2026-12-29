import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";

export type GenerationJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface GenerationJob<TInput = unknown, TState = unknown, TOutput = unknown> {
  id: string;
  kind: string;
  status: GenerationJobStatus;
  stage?: string;
  progress: number;
  input?: TInput;
  /** JSON checkpoint used to resume after a crash. */
  state?: TState;
  output?: TOutput;
  error?: string;
  projectId?: string;
  parentId?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationJobPatch<TState = unknown, TOutput = unknown> {
  status?: GenerationJobStatus;
  stage?: string;
  progress?: number;
  state?: TState;
  output?: TOutput;
  error?: string;
}

/**
 * Durable registry for multi-step AI generations (script, script split,
 * storyboard, audio, ...). Long CPU/LLM work keeps a JSON checkpoint in
 * PostgreSQL after every step; a restarted server re-queues the row and
 * resumes from that checkpoint instead of starting over.
 */
@Injectable()
export class GenerationJobsService {
  constructor(private readonly db: DatabaseService) {}

  async create<TInput>(
    kind: string,
    input: TInput,
    options: { projectId?: string; parentId?: string; stage?: string } = {},
  ): Promise<GenerationJob<TInput>> {
    const id = crypto.randomUUID();
    const now = this.db.now();
    await this.db.run(
      `INSERT INTO generation_jobs
         (id, kind, status, stage, progress, input, state, output, error, project_id, parent_id, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, 0, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
      [
        id,
        kind,
        options.stage ?? null,
        JSON.stringify(input ?? null),
        options.projectId ?? null,
        options.parentId ?? null,
        now,
        now,
      ],
    );
    return (await this.get<TInput>(id))!;
  }

  async get<TInput = unknown, TState = unknown, TOutput = unknown>(
    id: string,
  ): Promise<GenerationJob<TInput, TState, TOutput> | undefined> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM generation_jobs WHERE id = ?", [id]);
    return row ? this.toJob<TInput, TState, TOutput>(row) : undefined;
  }

  async list<TInput = unknown, TState = unknown, TOutput = unknown>(
    kind?: string,
    limit = 50,
  ): Promise<Array<GenerationJob<TInput, TState, TOutput>>> {
    const rows = kind
      ? await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs WHERE kind = ? ORDER BY created_at DESC LIMIT ?",
          [kind, limit],
        )
      : await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs ORDER BY created_at DESC LIMIT ?",
          [limit],
        );
    return rows.map((row) => this.toJob<TInput, TState, TOutput>(row));
  }

  async listRecoverable<TInput = unknown, TState = unknown, TOutput = unknown>(
    kind?: string,
  ): Promise<Array<GenerationJob<TInput, TState, TOutput>>> {
    const rows = kind
      ? await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs WHERE kind = ? AND status IN ('queued', 'running') ORDER BY created_at ASC",
          [kind],
        )
      : await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs WHERE status IN ('queued', 'running') ORDER BY created_at ASC",
        );
    return rows.map((row) => this.toJob<TInput, TState, TOutput>(row));
  }

  async listClaimable<TInput = unknown, TState = unknown, TOutput = unknown>(
    kind?: string,
  ): Promise<Array<GenerationJob<TInput, TState, TOutput>>> {
    const now = this.db.now();
    const rows = kind
      ? await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs WHERE kind = ? AND (status = 'queued' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) ORDER BY created_at ASC",
          [kind, now],
        )
      : await this.db.query<Record<string, unknown>>(
          "SELECT * FROM generation_jobs WHERE status = 'queued' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) ORDER BY created_at ASC",
          [now],
        );
    return rows.map((row) => this.toJob<TInput, TState, TOutput>(row));
  }

  async claim(id: string, owner: string, leaseMs: number): Promise<GenerationJob | undefined> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + Math.max(1, leaseMs)).toISOString();
    const result = await this.db.run(
      "UPDATE generation_jobs SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND (status = 'queued' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))",
      [owner, expiresAt, now, id, now],
    );
    return result.changes > 0 ? this.get(id) : undefined;
  }

  async renewLease(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const now = this.db.now();
    const expiresAt = new Date(Date.parse(now) + Math.max(1, leaseMs)).toISOString();
    const result = await this.db.run(
      "UPDATE generation_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'",
      [expiresAt, now, id, owner],
    );
    return result.changes > 0;
  }

  async releaseClaim(id: string, owner: string, stage = "服务关闭后等待恢复"): Promise<boolean> {
    const result = await this.db.run(
      "UPDATE generation_jobs SET status = 'queued', stage = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'",
      [stage, this.db.now(), id, owner],
    );
    return result.changes > 0;
  }

  async update<TState = unknown, TOutput = unknown>(
    id: string,
    patch: GenerationJobPatch<TState, TOutput>,
  ): Promise<GenerationJob | undefined> {
    const current = await this.get(id);
    if (!current) return undefined;
    const next = {
      ...current,
      ...patch,
      updatedAt: this.db.now(),
    };
    const terminal = ["done", "failed", "cancelled"].includes(next.status);
    await this.db.run(
      `UPDATE generation_jobs SET
         status = ?, stage = ?, progress = ?, state = ?, output = ?, error = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.status,
        next.stage ?? null,
        next.progress,
        next.state === undefined ? null : JSON.stringify(next.state),
        next.output === undefined ? null : JSON.stringify(next.output),
        next.error ?? null,
        terminal ? null : current.leaseOwner ?? null,
        terminal ? null : current.leaseExpiresAt ?? null,
        next.updatedAt,
        id,
      ],
    );
    return this.get(id);
  }

  async updateClaimed<TState = unknown, TOutput = unknown>(
    id: string,
    owner: string,
    patch: GenerationJobPatch<TState, TOutput>,
  ): Promise<GenerationJob | undefined> {
    const current = await this.get(id);
    if (!current || current.leaseOwner !== owner || current.status !== "running") return undefined;
    const next = {
      ...current,
      ...patch,
      updatedAt: this.db.now(),
    };
    const terminal = ["done", "failed", "cancelled"].includes(next.status);
    const result = await this.db.run(
      `UPDATE generation_jobs SET
         status = ?, stage = ?, progress = ?, state = ?, output = ?, error = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      [
        next.status,
        next.stage ?? null,
        next.progress,
        next.state === undefined ? null : JSON.stringify(next.state),
        next.output === undefined ? null : JSON.stringify(next.output),
        next.error ?? null,
        terminal ? null : owner,
        terminal ? null : current.leaseExpiresAt ?? null,
        next.updatedAt,
        id,
        owner,
      ],
    );
    return result.changes > 0 ? this.get(id) : undefined;
  }

  private toJob<TInput, TState, TOutput>(row: Record<string, unknown>): GenerationJob<TInput, TState, TOutput> {
    const parse = <T>(value: unknown): T | undefined => {
      if (value === null || value === undefined) return undefined;
      try {
        return JSON.parse(String(value)) as T;
      } catch {
        return undefined;
      }
    };
    return {
      id: String(row.id),
      kind: String(row.kind),
      status: String(row.status) as GenerationJobStatus,
      stage: row.stage ? String(row.stage) : undefined,
      progress: Number(row.progress ?? 0),
      input: parse<TInput>(row.input),
      state: parse<TState>(row.state),
      output: parse<TOutput>(row.output),
      error: row.error ? String(row.error) : undefined,
      projectId: row.project_id ? String(row.project_id) : undefined,
      parentId: row.parent_id ? String(row.parent_id) : undefined,
      leaseOwner: row.lease_owner ? String(row.lease_owner) : undefined,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
