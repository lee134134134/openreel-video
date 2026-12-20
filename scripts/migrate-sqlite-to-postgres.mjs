#!/usr/bin/env node
/**
 * One-off migration: OpenReel SQLite database -> PostgreSQL.
 *
 * Usage:
 *   DATABASE_URL=postgres://openreel:openreel@127.0.0.1:5432/openreel \
 *     node scripts/migrate-sqlite-to-postgres.mjs [--source ~/.openreel/server/openreel-server.db] [--dry-run]
 *
 * The script:
 *  1. creates the PostgreSQL schema (same idempotent DDL the server runs),
 *  2. copies every known table row by row, intersecting the columns present
 *     in the source SQLite file with the columns of the target table
 *     (old databases miss columns that were added later),
 *  3. inserts with ON CONFLICT DO NOTHING so a re-run is safe,
 *  4. fixes the chat_messages BIGSERIAL sequence,
 *  5. prints a per-table source/inserted/skipped report.
 *
 * Take a consistent snapshot first if the old server is still running:
 *   sqlite3 ~/.openreel/server/openreel-server.db ".backup /tmp/openreel-backup.db"
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

// `pg` is a dependency of @openreel/server, not of the repo root.
const require = createRequire(path.join(import.meta.dirname, "..", "apps", "server", "package.json"));
const { Pool } = require("pg");

const args = process.argv.slice(2);
const sourceArg = args.indexOf("--source");
const source = sourceArg >= 0
  ? args[sourceArg + 1]
  : path.join(homedir(), ".openreel", "server", "openreel-server.db");
const dryRun = args.includes("--dry-run");
const databaseUrl = process.env.DATABASE_URL || "postgres://openreel:openreel@127.0.0.1:5432/openreel";

const TABLES = [
  "projects",
  "uploads",
  "render_jobs",
  "videogen_jobs",
  "publish_records",
  "plugin_state",
  "chat_sessions",
  "chat_messages",
  "tts_jobs",
  "tts_chunk_cache",
  "tts_job_segments",
  "tts_script_drafts",
  "generation_jobs",
  "reference_analyses",
];

/** The server keeps its DDL in database.module.ts; reuse it verbatim. */
function loadSchema() {
  const tsPath = path.join(import.meta.dirname, "..", "apps", "server", "src", "database", "database.module.ts");
  const source = readFileSync(tsPath, "utf8");
  const match = source.match(/const STATEMENT_SCHEMA = `([\s\S]*?)`;/);
  if (!match || !match[1].includes("CREATE TABLE IF NOT EXISTS projects")) {
    throw new Error(`无法从 ${tsPath} 提取 STATEMENT_SCHEMA`);
  }
  return match[1];
}

function toPgValue(value) {
  if (value instanceof Uint8Array) return Buffer.from(value);
  return value;
}

const sqlite = new DatabaseSync(source, { readOnly: true });
const pool = new Pool({ connectionString: databaseUrl });

try {
  console.log(`源数据库: ${source}`);
  console.log(`目标数据库: ${databaseUrl.replace(/:\/\/[^@]*@/, "://***@")}`);
  await pool.query(loadSchema());
  console.log("PostgreSQL schema 就绪");

  const report = [];
  for (const table of TABLES) {
    const exists = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) {
      report.push({ table, source: 0, inserted: 0, skipped: 0, note: "源库无此表" });
      continue;
    }
    const sourceColumns = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
    const target = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
      [table],
    );
    const targetColumns = new Set(target.rows.map((row) => String(row.column_name)));
    const columns = sourceColumns.filter((column) => targetColumns.has(column));
    if (!columns.length) {
      report.push({ table, source: 0, inserted: 0, skipped: 0, note: "无公共列" });
      continue;
    }

    // rowid order preserves insertion order for BIGSERIAL columns.
    const order = table === "chat_messages" ? "ORDER BY rowid" : "";
    const rows = sqlite.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}" ${order}`).all();
    let inserted = 0;
    if (!dryRun && rows.length) {
      const columnList = columns.map((column) => `"${column}"`).join(", ");
      const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
      const sql = `INSERT INTO "${table}" (${columnList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
      for (let start = 0; start < rows.length; start += 200) {
        const batch = rows.slice(start, start + 200);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          for (const row of batch) {
            const result = await client.query(sql, columns.map((column) => toPgValue(row[column])));
            inserted += result.rowCount ?? 0;
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw new Error(`${table} 迁移失败: ${err.message}`);
        } finally {
          client.release();
        }
      }
    }
    report.push({ table, source: rows.length, inserted, skipped: rows.length - inserted });
  }

  if (!dryRun) {
    await pool.query(
      `SELECT setval(pg_get_serial_sequence('chat_messages', 'seq'), GREATEST((SELECT COALESCE(MAX(seq), 1) FROM chat_messages), 1))`,
    );
  }

  console.log("\n表                源行数   已插入   跳过");
  for (const row of report) {
    console.log(
      `${row.table.padEnd(20)} ${String(row.source).padStart(6)} ${String(row.inserted).padStart(8)} ${String(row.skipped).padStart(6)}${row.note ? `  (${row.note})` : ""}`,
    );
  }
  if (dryRun) console.log("\n--dry-run：未写入任何数据");
} finally {
  sqlite.close();
  await pool.end();
}
