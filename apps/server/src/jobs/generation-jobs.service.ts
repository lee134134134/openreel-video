import { Injectable } from "@nestjs/common";
import { SqliteService } from "../database/database.module";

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
 * SQLite after every step; a restarted server re-queues the row and resumes
 * from that checkpoint instead of starting over.
 */
@Injectable()
export class GenerationJobsService {
  constructor(private readonly sqlite: SqliteService) {}

  create<TInput>(
    kind: string,
    input: TInput,
    options: { projectId?: string; parentId?: string; stage?: string } = {},
  ): GenerationJob<TInput> {
    const id = crypto.randomUUID();
    const now = this.sqlite.now();
    this.sqlite
      .get()
      .prepare(
        `INSERT INTO generation_jobs
           (id, kind, status, stage, progress, input, state, output, error, project_id, parent_id, created_at, updated_at)
         VALUES (?, ?, 'queued', ?, 0, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        options.stage ?? null,
        JSON.stringify(input ?? null),
        options.projectId ?? null,
        options.parentId ?? null,
        now,
        now,
      );
    return this.get<TInput>(id)!;
  }

  get<TInput = unknown, TState = unknown, TOutput = unknown>(
    id: string,
  ): GenerationJob<TInput, TState, TOutput> | undefined {
    const row = this.sqlite
      .get()
      .prepare("SELECT * FROM generation_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.toJob<TInput, TState, TOutput>(row) : undefined;
  }

  list<TInput = unknown, TState = unknown, TOutput = unknown>(
    kind?: string,
    limit = 50,
  ): Array<GenerationJob<TInput, TState, TOutput>> {
    const rows = kind
      ? (this.sqlite
          .get()
          .prepare("SELECT * FROM generation_jobs WHERE kind = ? ORDER BY created_at DESC LIMIT ?")
          .all(kind, limit) as Array<Record<string, unknown>>)
      : (this.sqlite
          .get()
          .prepare("SELECT * FROM generation_jobs ORDER BY created_at DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((row) => this.toJob<TInput, TState, TOutput>(row));
  }

  listRecoverable<TInput = unknown, TState = unknown, TOutput = unknown>(
    kind?: string,
  ): Array<GenerationJob<TInput, TState, TOutput>> {
    const rows = kind
      ? (this.sqlite
          .get()
          .prepare(
            "SELECT * FROM generation_jobs WHERE kind = ? AND status IN ('queued', 'running') ORDER BY created_at ASC",
          )
          .all(kind) as Array<Record<string, unknown>>)
      : (this.sqlite
          .get()
          .prepare(
            "SELECT * FROM generation_jobs WHERE status IN ('queued', 'running') ORDER BY created_at ASC",
          )
          .all() as Array<Record<string, unknown>>);
    return rows.map((row) => this.toJob<TInput, TState, TOutput>(row));
  }

  update<TState = unknown, TOutput = unknown>(
    id: string,
    patch: GenerationJobPatch<TState, TOutput>,
  ): GenerationJob | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const next = {
      ...current,
      ...patch,
      updatedAt: this.sqlite.now(),
    };
    this.sqlite
      .get()
      .prepare(
        `UPDATE generation_jobs SET
           status = ?, stage = ?, progress = ?, state = ?, output = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.status,
        next.stage ?? null,
        next.progress,
        next.state === undefined ? null : JSON.stringify(next.state),
        next.output === undefined ? null : JSON.stringify(next.output),
        next.error ?? null,
        next.updatedAt,
        id,
      );
    return this.get(id);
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
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
