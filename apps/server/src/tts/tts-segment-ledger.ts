import * as crypto from "node:crypto";
import type { DatabaseService } from "../database/database.module";
import type { TtsChunkCache } from "./tts-chunk-cache";

/**
 * Durable per-segment ledger for long TTS jobs.
 *
 * The chunk cache already keeps validated audio, but it does not answer
 * "which segment of which job ran, when, with what quality metrics". This
 * ledger records every segment's lifecycle in PostgreSQL so a 25k-character job
 * is fully auditable and resumable: a restarted server can see exactly what
 * was done, what failed and what is still pending.
 */

export type TtsSegmentStatus = "pending" | "running" | "done" | "failed" | "superseded";

export interface TtsSegmentPlanEntry {
  /** Stable content hash of the segment (derived from its cache key). */
  key: string;
  position: number;
  textChars: number;
}

export interface TtsSegmentCompletion {
  cacheKey?: string;
  durationSec?: number;
  meanVolumeDb?: number;
  maxVolumeDb?: number;
  /** "cache" = reused validated audio, "synthesized" = generated now. */
  source?: "cache" | "synthesized";
  issues?: unknown;
}

export interface TtsSegmentRecord {
  jobId: string;
  key: string;
  position: number;
  textChars: number;
  status: TtsSegmentStatus;
  source?: string;
  attempts: number;
  cacheKey?: string;
  durationSec?: number;
  meanVolumeDb?: number;
  maxVolumeDb?: number;
  issues?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TtsSegmentSummary {
  total: number;
  pending: number;
  running: number;
  done: number;
  failed: number;
  superseded: number;
}

export interface TtsSegmentLedger {
  begin(jobId: string, segments: TtsSegmentPlanEntry[]): Promise<void>;
  running(jobId: string, key: string, attempt: number): Promise<void>;
  done(jobId: string, key: string, completion: TtsSegmentCompletion): Promise<void>;
  failed(jobId: string, key: string, error: string, issues?: unknown): Promise<void>;
  /** Retain an adaptive-split parent for audit without treating it as active work. */
  supersede(jobId: string, key: string, reason: string): Promise<void>;
  /** Move a segment back to pending (stale running row, or its cached audio is gone). */
  reset(jobId: string, key: string, reason?: string): Promise<void>;
  list(jobId: string): Promise<TtsSegmentRecord[]>;
  summary(jobId: string): Promise<TtsSegmentSummary>;
}

/**
 * Stable ledger key for one segment: content hash of its cache key. The cache
 * primary key is the cache key, so `segmentKeyForCacheKey(cache.keys()[i])`
 * maps cached audio back to the ledger row that produced it.
 */
export function segmentKeyForCacheKey(cacheKey: string): string {
  return crypto.createHash("sha1").update(cacheKey).digest("hex");
}

interface LedgerRow {
  job_id?: string;
  segment_key?: string;
  position?: number;
  text_chars?: number;
  status?: string;
  source?: string | null;
  attempts?: number;
  cache_key?: string | null;
  duration_sec?: number | null;
  mean_volume_db?: number | null;
  max_volume_db?: number | null;
  issues?: string | null;
  error?: string | null;
  created_at?: string;
  updated_at?: string;
}

function optionalNumber(value: number | null | undefined): number | undefined {
  return value === null || value === undefined ? undefined : Number(value);
}

export class TtsSegmentLedgerStore implements TtsSegmentLedger {
  constructor(private readonly db: DatabaseService) {}

  async begin(jobId: string, segments: TtsSegmentPlanEntry[]): Promise<void> {
    if (!jobId || !segments.length) return;
    try {
      const now = this.db.now();
      await this.db.transaction(async (tx) => {
        for (const segment of segments) {
          await tx.run(
            `INSERT INTO tts_job_segments
               (job_id, segment_key, position, text_chars, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', ?, ?)
             ON CONFLICT(job_id, segment_key) DO UPDATE SET
               position = excluded.position,
               text_chars = excluded.text_chars,
               updated_at = excluded.updated_at`,
            [jobId, segment.key, segment.position, segment.textChars, now, now],
          );
        }
      });
    } catch (err) {
      console.warn(`[tts] 记录分段计划失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async running(jobId: string, key: string, attempt: number): Promise<void> {
    if (!jobId) return;
    try {
      const now = this.db.now();
      await this.db.run(
        `INSERT INTO tts_job_segments
           (job_id, segment_key, position, text_chars, status, attempts, created_at, updated_at)
         VALUES (?, ?, 0, 0, 'running', ?, ?, ?)
         ON CONFLICT(job_id, segment_key) DO UPDATE SET
           status = 'running',
           attempts = ?,
           error = NULL,
           updated_at = excluded.updated_at`,
        [jobId, key, Math.max(1, attempt), now, now, Math.max(1, attempt)],
      );
    } catch (err) {
      console.warn(`[tts] 记录分段开始失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async done(jobId: string, key: string, completion: TtsSegmentCompletion): Promise<void> {
    if (!jobId) return;
    try {
      const now = this.db.now();
      await this.db.run(
        `INSERT INTO tts_job_segments
           (job_id, segment_key, position, text_chars, status, source, cache_key,
            duration_sec, mean_volume_db, max_volume_db, issues, created_at, updated_at)
         VALUES (?, ?, 0, 0, 'done', ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id, segment_key) DO UPDATE SET
           status = 'done',
           source = excluded.source,
           cache_key = excluded.cache_key,
           duration_sec = excluded.duration_sec,
           mean_volume_db = excluded.mean_volume_db,
           max_volume_db = excluded.max_volume_db,
           issues = excluded.issues,
           error = NULL,
           updated_at = excluded.updated_at`,
        [
          jobId,
          key,
          completion.source ?? null,
          completion.cacheKey ?? null,
          completion.durationSec ?? null,
          completion.meanVolumeDb ?? null,
          completion.maxVolumeDb ?? null,
          completion.issues === undefined ? null : JSON.stringify(completion.issues),
          now,
          now,
        ],
      );
    } catch (err) {
      console.warn(`[tts] 记录分段完成失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async failed(jobId: string, key: string, error: string, issues?: unknown): Promise<void> {
    if (!jobId) return;
    try {
      const now = this.db.now();
      await this.db.run(
        `INSERT INTO tts_job_segments
           (job_id, segment_key, position, text_chars, status, issues, error, created_at, updated_at)
         VALUES (?, ?, 0, 0, 'failed', ?, ?, ?, ?)
         ON CONFLICT(job_id, segment_key) DO UPDATE SET
           status = 'failed',
           issues = excluded.issues,
           error = excluded.error,
           updated_at = excluded.updated_at`,
        [
          jobId,
          key,
          issues === undefined ? null : JSON.stringify(issues),
          error.slice(0, 1_000),
          now,
          now,
        ],
      );
    } catch (err) {
      console.warn(`[tts] 记录分段失败失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async supersede(jobId: string, key: string, reason: string): Promise<void> {
    if (!jobId) return;
    try {
      const now = this.db.now();
      await this.db.run(
        `UPDATE tts_job_segments
         SET status = 'superseded', error = ?, updated_at = ?
         WHERE job_id = ? AND segment_key = ?`,
        [reason.slice(0, 1_000), now, jobId, key],
      );
    } catch (err) {
      console.warn(`[tts] 标记已拆分父分段失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async reset(jobId: string, key: string, reason?: string): Promise<void> {
    if (!jobId) return;
    try {
      const now = this.db.now();
      await this.db.run(
        `UPDATE tts_job_segments
         SET status = 'pending', error = ?, updated_at = ?
         WHERE job_id = ? AND segment_key = ?`,
        [reason ? reason.slice(0, 1_000) : null, now, jobId, key],
      );
    } catch (err) {
      console.warn(`[tts] 重置分段状态失败: ${String((err as Error)?.message ?? err)}`);
    }
  }

  async list(jobId: string): Promise<TtsSegmentRecord[]> {
    try {
      const rows = await this.db.query<LedgerRow>(
        "SELECT * FROM tts_job_segments WHERE job_id = ? ORDER BY position, created_at",
        [jobId],
      );
      return rows.map((row) => ({
        jobId,
        key: String(row.segment_key ?? ""),
        position: Number(row.position ?? 0),
        textChars: Number(row.text_chars ?? 0),
        status: (row.status ?? "pending") as TtsSegmentStatus,
        source: row.source ?? undefined,
        attempts: Number(row.attempts ?? 0),
        cacheKey: row.cache_key ?? undefined,
        durationSec: optionalNumber(row.duration_sec),
        meanVolumeDb: optionalNumber(row.mean_volume_db),
        maxVolumeDb: optionalNumber(row.max_volume_db),
        issues: row.issues ? JSON.parse(String(row.issues)) : undefined,
        error: row.error ?? undefined,
        createdAt: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
      }));
    } catch {
      return [];
    }
  }

  async summary(jobId: string): Promise<TtsSegmentSummary> {
    const out: TtsSegmentSummary = { total: 0, pending: 0, running: 0, done: 0, failed: 0, superseded: 0 };
    for (const segment of await this.list(jobId)) {
      if (segment.status === "superseded") {
        out.superseded += 1;
        continue;
      }
      out.total += 1;
      if (segment.status === "done") out.done += 1;
      else if (segment.status === "failed") out.failed += 1;
      else if (segment.status === "running") out.running += 1;
      else out.pending += 1;
    }
    return out;
  }
}

export interface TtsLedgerReconcileReport {
  jobId: string;
  checked: number;
  /** Non-done rows whose validated audio still exists in the chunk cache. */
  recovered: number;
  /** Rows moved back to pending: stale running rows or pruned cache audio. */
  reset: number;
  /** Done rows whose cache entry was re-linked after a cache key change. */
  relinked: number;
}

/**
 * Make the ledger agree with the durable segment cache after a crash/restart.
 *
 * Ordering guarantees on the write path are file → cache → ledger. A crash can
 * therefore leave: (a) a `running` row whose audio is already cached, or
 * (b) a `done` row whose cache entry was pruned later. Reconciling both ways
 * keeps resume exact: no segment is synthesized twice, none is skipped.
 * Cache keys are content hashes, so `sha1(cacheKey)` is the ledger key.
 */
export async function reconcileTtsLedger(
  ledger: TtsSegmentLedger,
  cache: Pick<TtsChunkCache, "get" | "keys">,
  jobId: string,
): Promise<TtsLedgerReconcileReport> {
  const report: TtsLedgerReconcileReport = { jobId, checked: 0, recovered: 0, reset: 0, relinked: 0 };
  const segments = await ledger.list(jobId);
  report.checked = segments.length;
  if (!segments.length) return report;

  const cached = new Map<string, { cacheKey: string; entry: NonNullable<Awaited<ReturnType<TtsChunkCache["get"]>>> }>();
  for (const cacheKey of await cache.keys()) {
    const entry = await cache.get(cacheKey);
    if (entry && entry.durationSec > 0) cached.set(segmentKeyForCacheKey(cacheKey), { cacheKey, entry });
  }

  for (const segment of segments) {
    if (segment.status === "done") {
      if (segment.cacheKey && (await cache.get(segment.cacheKey))) continue;
      const hit = cached.get(segment.key);
      if (hit) {
        await ledger.done(jobId, segment.key, {
          cacheKey: hit.cacheKey,
          durationSec: hit.entry.durationSec,
          meanVolumeDb: hit.entry.meanVolumeDb,
          maxVolumeDb: hit.entry.maxVolumeDb,
          source: "cache",
        });
        report.relinked += 1;
      } else {
        await ledger.reset(jobId, segment.key, "缓存音频已失效，需重新合成");
        report.reset += 1;
      }
      continue;
    }

    const hit = cached.get(segment.key);
    if (hit) {
      await ledger.done(jobId, segment.key, {
        cacheKey: hit.cacheKey,
        durationSec: hit.entry.durationSec,
        meanVolumeDb: hit.entry.meanVolumeDb,
        maxVolumeDb: hit.entry.maxVolumeDb,
        source: "cache",
      });
      report.recovered += 1;
    } else if (segment.status === "running") {
      await ledger.reset(jobId, segment.key, "上次进程中断，未留下有效音频");
      report.reset += 1;
    }
  }
  return report;
}
