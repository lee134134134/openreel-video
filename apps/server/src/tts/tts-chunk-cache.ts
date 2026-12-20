import type { DatabaseService } from "../database/database.module";

/**
 * Content-addressed cache for validated TTS segments.
 *
 * Only segments that passed the machine quality gate are written here, and
 * they are stored as MP3 (the working format of the narration pipeline), so a
 * cache hit can be handed to the merge step directly. The cache lives in
 * PostgreSQL next to the job records, which keeps segment audio and its quality
 * metadata together and survives a server restart.
 */

export interface TtsChunkCacheEntry {
  key: string;
  format: string;
  audio: Buffer;
  durationSec: number;
  textChars: number;
  meanVolumeDb?: number;
  maxVolumeDb?: number;
  /** Quality-gate report kept for debugging a cached segment. */
  checks?: unknown;
}

export interface TtsChunkCache {
  get(key: string): Promise<TtsChunkCacheEntry | null>;
  put(entry: TtsChunkCacheEntry): Promise<void>;
  /** All cache keys (used to reconcile the ledger after a restart). */
  keys(): Promise<string[]>;
  /** Keep the most recently used entries within count and byte budgets. */
  prune(maxEntries: number, maxBytes: number): Promise<void>;
}

interface CacheRow {
  key?: string;
  format?: string;
  audio?: Buffer;
  byte_size?: number;
  duration_sec?: number;
  text_chars?: number;
  mean_volume_db?: number | null;
  max_volume_db?: number | null;
  checks?: string | null;
}

export class TtsChunkCacheStore implements TtsChunkCache {
  constructor(private readonly db: DatabaseService) {}

  async get(key: string): Promise<TtsChunkCacheEntry | null> {
    try {
      const row = await this.db.get<CacheRow>(
        `SELECT key, format, audio, byte_size, duration_sec, text_chars, mean_volume_db, max_volume_db, checks
         FROM tts_chunk_cache WHERE key = ?`,
        [key],
      );
      if (!row?.audio) return null;
      const audio = Buffer.from(row.audio);
      if (!audio.length) return null;
      await this.db.run("UPDATE tts_chunk_cache SET last_used_at = ? WHERE key = ?", [this.db.now(), key]);
      return {
        key,
        format: String(row.format ?? "mp3"),
        audio,
        durationSec: Number(row.duration_sec ?? 0),
        textChars: Number(row.text_chars ?? 0),
        meanVolumeDb: row.mean_volume_db === null || row.mean_volume_db === undefined ? undefined : Number(row.mean_volume_db),
        maxVolumeDb: row.max_volume_db === null || row.max_volume_db === undefined ? undefined : Number(row.max_volume_db),
        checks: row.checks ? JSON.parse(String(row.checks)) : undefined,
      };
    } catch {
      // A cache miss is always safe.
      return null;
    }
  }

  async put(entry: TtsChunkCacheEntry): Promise<void> {
    try {
      const now = this.db.now();
      await this.db.run(
        `INSERT INTO tts_chunk_cache
           (key, format, audio, byte_size, duration_sec, text_chars, mean_volume_db, max_volume_db, checks, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           format = excluded.format,
           audio = excluded.audio,
           byte_size = excluded.byte_size,
           duration_sec = excluded.duration_sec,
           text_chars = excluded.text_chars,
           mean_volume_db = excluded.mean_volume_db,
           max_volume_db = excluded.max_volume_db,
           checks = excluded.checks,
           last_used_at = excluded.last_used_at`,
        [
          entry.key,
          entry.format,
          entry.audio,
          entry.audio.byteLength,
          entry.durationSec,
          entry.textChars,
          entry.meanVolumeDb ?? null,
          entry.maxVolumeDb ?? null,
          entry.checks === undefined ? null : JSON.stringify(entry.checks),
          now,
          now,
        ],
      );
    } catch (err) {
      // Caching is an optimization: a failed write must not fail the synthesis.
      console.warn(`[tts] 缓存分段音频失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async keys(): Promise<string[]> {
    try {
      const rows = await this.db.query<{ key?: string }>("SELECT key FROM tts_chunk_cache");
      return rows.map((row) => String(row.key ?? "")).filter(Boolean);
    } catch {
      return [];
    }
  }

  async prune(maxEntries: number, maxBytes: number): Promise<void> {
    if (maxEntries <= 0 || maxBytes <= 0) return;
    try {
      const rows = await this.db.query<{ key?: string; byte_size?: number }>(
        "SELECT key, byte_size FROM tts_chunk_cache ORDER BY last_used_at DESC",
      );
      let bytes = 0;
      const removals: string[] = [];
      rows.forEach((row, index) => {
        bytes += Number(row.byte_size ?? 0);
        if (index >= maxEntries || bytes > maxBytes) removals.push(String(row.key));
      });
      for (const key of removals) {
        await this.db.run("DELETE FROM tts_chunk_cache WHERE key = ?", [key]);
      }
    } catch {
      // Pruning is best effort.
    }
  }
}
