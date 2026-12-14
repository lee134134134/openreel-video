import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteService } from "../database/database.module";
import { SqliteTtsChunkCache } from "./tts-chunk-cache";
import { SqliteTtsSegmentLedger, reconcileTtsLedger, segmentKeyForCacheKey } from "./tts-segment-ledger";

let workDir = "";
let sqlite: SqliteService | undefined;

function setup(): { ledger: SqliteTtsSegmentLedger; cache: SqliteTtsChunkCache } {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-reconcile-"));
  sqlite = new SqliteService({ settings: { dataDir: workDir } } as never);
  return { ledger: new SqliteTtsSegmentLedger(sqlite), cache: new SqliteTtsChunkCache(sqlite) };
}

function putCache(cache: SqliteTtsChunkCache, cacheKey: string, durationSec = 3): void {
  cache.put({
    key: cacheKey,
    format: "mp3",
    audio: Buffer.from("fake-mp3"),
    durationSec,
    textChars: 20,
    meanVolumeDb: -18,
    maxVolumeDb: -3,
  });
}

afterEach(() => {
  sqlite?.onModuleDestroy();
  sqlite = undefined;
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
});

describe("reconcileTtsLedger", () => {
  it("recovers a crash between cache.put and ledger.done, and resets a stale running row", () => {
    const { ledger, cache } = setup();
    const keyA = segmentKeyForCacheKey("cache-a");
    const keyB = segmentKeyForCacheKey("cache-b");
    const keyC = segmentKeyForCacheKey("cache-c");
    ledger.begin("job-1", [
      { key: keyA, position: 0, textChars: 10 },
      { key: keyB, position: 1, textChars: 10 },
      { key: keyC, position: 2, textChars: 10 },
    ]);
    // a finished normally, b crashed after its audio was cached, c crashed mid-request.
    putCache(cache, "cache-a");
    ledger.done("job-1", keyA, { cacheKey: "cache-a", durationSec: 3 });
    putCache(cache, "cache-b");
    ledger.running("job-1", keyB, 1);
    ledger.running("job-1", keyC, 1);

    const report = reconcileTtsLedger(ledger, cache, "job-1");

    expect(report).toMatchObject({ checked: 3, recovered: 1, reset: 1, relinked: 0 });
    const rows = Object.fromEntries(ledger.list("job-1").map((row) => [row.key, row]));
    expect(rows[keyA].status).toBe("done");
    expect(rows[keyB].status).toBe("done");
    expect(rows[keyB].source).toBe("cache");
    expect(rows[keyB].durationSec).toBeCloseTo(3);
    expect(rows[keyC].status).toBe("pending");
    expect(rows[keyC].error).toContain("中断");
    expect(ledger.summary("job-1")).toEqual({ total: 3, pending: 1, running: 0, done: 2, failed: 0 });
  });

  it("resets a done row whose cached audio was pruned", () => {
    const { ledger } = setup();
    const key = segmentKeyForCacheKey("cache-gone");
    ledger.begin("job-2", [{ key, position: 0, textChars: 10 }]);
    ledger.done("job-2", key, { cacheKey: "cache-gone", durationSec: 3 });

    // No cache entry exists for cache-gone.
    const report = reconcileTtsLedger(ledger, { get: () => null, keys: () => [] }, "job-2");

    expect(report).toMatchObject({ recovered: 0, reset: 1, relinked: 0 });
    expect(ledger.list("job-2")[0].status).toBe("pending");
  });

  it("re-links a done row that lost its cache key but whose audio still exists", () => {
    const { ledger, cache } = setup();
    const key = segmentKeyForCacheKey("cache-relink");
    ledger.begin("job-3", [{ key, position: 0, textChars: 10 }]);
    // done without a cache_key column (e.g. written by an older build)
    ledger.done("job-3", key, { durationSec: 3 });
    putCache(cache, "cache-relink");

    const report = reconcileTtsLedger(ledger, cache, "job-3");

    expect(report).toMatchObject({ recovered: 0, reset: 0, relinked: 1 });
    const row = ledger.list("job-3")[0];
    expect(row.status).toBe("done");
    expect(row.cacheKey).toBe("cache-relink");
  });

  it("is idempotent: a second pass changes nothing", () => {
    const { ledger, cache } = setup();
    const key = segmentKeyForCacheKey("cache-x");
    ledger.begin("job-4", [{ key, position: 0, textChars: 10 }]);
    putCache(cache, "cache-x");
    ledger.running("job-4", key, 1);

    expect(reconcileTtsLedger(ledger, cache, "job-4").recovered).toBe(1);
    expect(reconcileTtsLedger(ledger, cache, "job-4")).toMatchObject({ recovered: 0, reset: 0, relinked: 0 });
    expect(ledger.summary("job-4")).toEqual({ total: 1, pending: 0, running: 0, done: 1, failed: 0 });
  });
});
