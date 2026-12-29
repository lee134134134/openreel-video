import { Injectable, OnModuleDestroy, Global, Module, Logger } from "@nestjs/common";
import { Pool, types, type PoolClient, type QueryResultRow } from "pg";
import { SettingsService } from "../config/settings.module";

/**
 * PostgreSQL connection pool + schema migrations.
 *
 * The schema migrations are idempotent CREATE TABLE IF NOT EXISTS statements.
 * Call sites use `?` placeholders (SQLite style); they are rewritten to `$1..$n`
 * here so the SQL in the services stays portable and readable.
 *
 * BIGINT (OID 20) is returned as a JS number: every counter we store is far
 * below 2^53, and call sites treat sizes/progress as numbers.
 */
types.setTypeParser(20, (value) => Number(value));

const STATEMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  source TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_versions_project_version ON project_versions(project_id, version);
CREATE INDEX IF NOT EXISTS idx_project_versions_project_created ON project_versions(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  path TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS render_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  progress DOUBLE PRECISION NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  output_format TEXT NOT NULL DEFAULT 'mp4',
  output_url TEXT,
  input_files TEXT,
  transcode_options TEXT,
  videogen_job_id TEXT,
  log_tail TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS warnings TEXT;
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TEXT;
CREATE INDEX IF NOT EXISTS idx_render_jobs_claim ON render_jobs (state, lease_expires_at, created_at);
CREATE TABLE IF NOT EXISTS videogen_jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  progress DOUBLE PRECISION NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  plan TEXT NOT NULL,
  adapter_id TEXT,
  project_id TEXT,
  duration_sec DOUBLE PRECISION,
  video_path TEXT,
  review_cut_path TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending',
  review_notes TEXT,
  reviewed_at TEXT,
  publish_video_path TEXT,
  publish_rendition_json TEXT,
  warnings TEXT,
  eval_json TEXT,
  scene_status_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS review_cut_path TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS review_notes TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS reviewed_at TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS publish_video_path TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS publish_rendition_json TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE videogen_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TEXT;
CREATE INDEX IF NOT EXISTS idx_videogen_jobs_claim ON videogen_jobs(state, lease_expires_at, created_at);
CREATE TABLE IF NOT EXISTS publish_records (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  state TEXT NOT NULL,
  platform_post_id TEXT,
  url TEXT,
  title TEXT NOT NULL,
  video_path TEXT NOT NULL,
  response_raw TEXT,
  error TEXT,
  scheduled_at TEXT,
  idempotency_key TEXT,
  requested_via TEXT,
  audit TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_state (
  manifest_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  credentials TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'New chat',
  project_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL,
  seq BIGSERIAL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_seq ON chat_messages(seq);
CREATE TABLE IF NOT EXISTS tts_jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  record TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tts_jobs_status ON tts_jobs(status);
CREATE TABLE IF NOT EXISTS tts_chunk_cache (
  key TEXT PRIMARY KEY,
  format TEXT NOT NULL DEFAULT 'mp3',
  audio BYTEA NOT NULL,
  byte_size INTEGER NOT NULL,
  duration_sec DOUBLE PRECISION NOT NULL,
  text_chars INTEGER NOT NULL,
  mean_volume_db DOUBLE PRECISION,
  max_volume_db DOUBLE PRECISION,
  checks TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tts_chunk_cache_used ON tts_chunk_cache(last_used_at);
CREATE TABLE IF NOT EXISTS tts_job_segments (
  job_id TEXT NOT NULL,
  segment_key TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  text_chars INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  source TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  cache_key TEXT,
  duration_sec DOUBLE PRECISION,
  mean_volume_db DOUBLE PRECISION,
  max_volume_db DOUBLE PRECISION,
  issues TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, segment_key)
);
CREATE INDEX IF NOT EXISTS idx_tts_job_segments_job ON tts_job_segments(job_id, position);
CREATE TABLE IF NOT EXISTS tts_script_drafts (
  project_id TEXT PRIMARY KEY,
  script TEXT NOT NULL DEFAULT '',
  doc_name TEXT,
  doc_source TEXT,
  audio_upload_id TEXT,
  audio_url TEXT,
  audio_voice_id TEXT,
  audio_duration_sec DOUBLE PRECISION,
  audio_chars INTEGER,
  audio_job_id TEXT,
  audio_updated_at TEXT,
  updated_at TEXT NOT NULL
);
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_upload_id TEXT;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_url TEXT;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_voice_id TEXT;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_duration_sec DOUBLE PRECISION;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_chars INTEGER;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_job_id TEXT;
ALTER TABLE tts_script_drafts ADD COLUMN IF NOT EXISTS audio_updated_at TEXT;
CREATE TABLE IF NOT EXISTS tts_script_draft_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  script TEXT NOT NULL DEFAULT '',
  doc_name TEXT,
  doc_source TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tts_script_draft_versions_project
  ON tts_script_draft_versions(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS generation_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT,
  progress DOUBLE PRECISION NOT NULL DEFAULT 0,
  input TEXT,
  state TEXT,
  output TEXT,
  error TEXT,
  project_id TEXT,
  parent_id TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TEXT;
CREATE INDEX IF NOT EXISTS idx_generation_jobs_kind ON generation_jobs(kind, status);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_project ON generation_jobs(project_id);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_claim ON generation_jobs(status, lease_expires_at, created_at);
CREATE TABLE IF NOT EXISTS reference_analyses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'text',
  source_ref TEXT,
  duration_sec DOUBLE PRECISION,
  summary TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reference_analyses_created ON reference_analyses(created_at);
CREATE TABLE IF NOT EXISTS media_review_items (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 1,
  time_sec DOUBLE PRECISION NOT NULL,
  end_sec DOUBLE PRECISION,
  frame INTEGER,
  fps DOUBLE PRECISION,
  segment_index INTEGER,
  context_text TEXT,
  category TEXT NOT NULL DEFAULT '其他',
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_review_items_target
  ON media_review_items(target_type, target_id, round, time_sec);
`;

/**
 * Rewrite SQLite-style `?` placeholders into PostgreSQL `$1..$n` while
 * skipping quoted literals (a `?` inside 'text' or "identifier" stays as is).
 */
export function toPgPlaceholders(sql: string): string {
  let index = 0;
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += sql[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "?") {
      index += 1;
      out += `$${index}`;
      continue;
    }
    out += ch;
  }
  return out;
}

export type DbParams = readonly unknown[];

export interface DbTx {
  query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: DbParams): Promise<T[]>;
  get<T extends QueryResultRow = QueryResultRow>(sql: string, params?: DbParams): Promise<T | undefined>;
  run(sql: string, params?: DbParams): Promise<{ changes: number }>;
}

@Injectable()
export class DatabaseService implements OnModuleDestroy, DbTx {
  private readonly logger = new Logger(DatabaseService.name);
  private pool?: Pool;
  private ready?: Promise<Pool>;

  constructor(private readonly settings: SettingsService) {}

  /** Pool factory; tests override this to run against an in-memory pg-mem. */
  protected createPool(): Pool {
    return new Pool({ connectionString: this.settings.settings.databaseUrl, max: 10 });
  }

  private async connect(): Promise<Pool> {
    if (!this.ready) {
      this.ready = (async () => {
        const pool = this.createPool();
        pool.on("error", (err) => this.logger.error(`PostgreSQL 连接池错误: ${err.message}`));
        await pool.query(STATEMENT_SCHEMA);
        this.pool = pool;
        return pool;
      })().catch((err) => {
        this.ready = undefined;
        throw err;
      });
    }
    return this.ready;
  }

  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: DbParams = []): Promise<T[]> {
    const pool = await this.connect();
    const result = await pool.query<T>(toPgPlaceholders(sql), [...params]);
    return result.rows;
  }

  async get<T extends QueryResultRow = QueryResultRow>(sql: string, params: DbParams = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }

  async run(sql: string, params: DbParams = []): Promise<{ changes: number }> {
    const pool = await this.connect();
    const result = await pool.query(toPgPlaceholders(sql), [...params]);
    return { changes: result.rowCount ?? 0 };
  }

  /** Run `fn` inside a single transaction; rolls back when it throws. */
  async transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
    const pool = await this.connect();
    const client: PoolClient = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx: DbTx = {
        query: async (sql, params = []) => (await client.query(toPgPlaceholders(sql), [...params])).rows as never,
        get: async (sql, params = []) => {
          const rows = (await client.query(toPgPlaceholders(sql), [...params])).rows;
          return rows[0] as never;
        },
        run: async (sql, params = []) => {
          const result = await client.query(toPgPlaceholders(sql), [...params]);
          return { changes: result.rowCount ?? 0 };
        },
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Namespaced key-value store used by plugin state and small flags. */
  async kvGet(table: "plugin_state" | "chat_sessions" | "projects", id: string): Promise<Record<string, unknown> | null> {
    const row = await this.get<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ?`, [id]);
    return row ?? null;
  }

  now(): string {
    return new Date().toISOString();
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
    this.pool = undefined;
    this.ready = undefined;
  }
}

@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
