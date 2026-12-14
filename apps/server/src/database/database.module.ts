import { Injectable, OnModuleDestroy, Global, Module } from "@nestjs/common";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { SettingsService } from "../config/settings.module";

/**
 * Thin synchronous wrapper around the built-in node:sqlite (no native deps).
 * Schema migrations are idempotent CREATE TABLE IF NOT EXISTS statements.
 *
 * node:sqlite is loaded through process.getBuiltinModule at runtime: bundlers
 * and test transformers with an outdated builtin list otherwise try to
 * resolve it as the "sqlite" package.
 */
interface SqliteBuiltin {
  DatabaseSync: new (path: string) => DatabaseSyncType;
}

function loadSqlite(): SqliteBuiltin {
  const loader = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqlite = loader?.("node:sqlite") as SqliteBuiltin | undefined;
  if (!sqlite?.DatabaseSync) {
    throw new Error("当前 Node 版本不支持 node:sqlite（需要 Node 22.13+）");
  }
  return sqlite;
}

const { DatabaseSync } = loadSqlite();

const STATEMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  path TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS render_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  output_format TEXT NOT NULL DEFAULT 'mp4',
  output_url TEXT,
  input_files TEXT,
  transcode_options TEXT,
  videogen_job_id TEXT,
  log_tail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS videogen_jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  plan TEXT NOT NULL,
  adapter_id TEXT,
  project_id TEXT,
  duration_sec REAL,
  video_path TEXT,
  warnings TEXT,
  eval_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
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
  created_at TEXT NOT NULL
);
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
  audio BLOB NOT NULL,
  byte_size INTEGER NOT NULL,
  duration_sec REAL NOT NULL,
  text_chars INTEGER NOT NULL,
  mean_volume_db REAL,
  max_volume_db REAL,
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
  duration_sec REAL,
  mean_volume_db REAL,
  max_volume_db REAL,
  issues TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, segment_key)
);
CREATE INDEX IF NOT EXISTS idx_tts_job_segments_job ON tts_job_segments(job_id, position);
CREATE TABLE IF NOT EXISTS generation_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT,
  progress REAL NOT NULL DEFAULT 0,
  input TEXT,
  state TEXT,
  output TEXT,
  error TEXT,
  project_id TEXT,
  parent_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_kind ON generation_jobs(kind, status);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_project ON generation_jobs(project_id);
CREATE TABLE IF NOT EXISTS reference_analyses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'text',
  source_ref TEXT,
  duration_sec REAL,
  summary TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reference_analyses_created ON reference_analyses(created_at);
`;

@Injectable()
export class SqliteService implements OnModuleDestroy {
  private db?: DatabaseSyncType;

  constructor(private readonly settings: SettingsService) {}

  /** Namespaced key-value store used by plugin state and small flags. */
  kvGet(table: "plugin_state" | "chat_sessions" | "projects", id: string): Record<string, unknown> | null {
    const db = this.get();
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ?? null;
  }

  get(): DatabaseSyncType {
    if (!this.db) {
      const fs = require("node:fs") as typeof import("node:fs");
      fs.mkdirSync(this.settings.settings.dataDir, { recursive: true });
      this.db = new DatabaseSync(`${this.settings.settings.dataDir}/openreel-server.db`);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec(STATEMENT_SCHEMA);
      this.ensureColumn("videogen_jobs", "warnings", "warnings TEXT");
      this.ensureColumn("videogen_jobs", "project_id", "project_id TEXT");
      this.ensureColumn("videogen_jobs", "eval_json", "eval_json TEXT");
      this.ensureColumn("videogen_jobs", "scene_status_json", "scene_status_json TEXT");
      this.ensureColumn("videogen_jobs", "attempts", "attempts INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn("publish_records", "scheduled_at", "scheduled_at TEXT");
      this.ensureColumn("publish_records", "idempotency_key", "idempotency_key TEXT");
      this.ensureColumn("publish_records", "requested_via", "requested_via TEXT");
      this.ensureColumn("publish_records", "audit", "audit TEXT");
      this.ensureColumn("publish_records", "attempt_count", "attempt_count INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn("publish_records", "last_checked_at", "last_checked_at TEXT");
    }
    return this.db;
  }

  /** Idempotent column backfill for databases created before a schema bump. */
  private ensureColumn(table: string, column: string, ddl: string): void {
    const db = this.db!;
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!rows.some((row) => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }

  now(): string {
    return new Date().toISOString();
  }

  onModuleDestroy(): void {
    this.db?.close();
  }
}

@Global()
@Module({
  providers: [SqliteService],
  exports: [SqliteService],
})
export class DatabaseModule {}
