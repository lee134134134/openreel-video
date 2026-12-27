import { afterEach, describe, expect, it } from "vitest";
import { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { TtsChunkCacheStore } from "./tts-chunk-cache";
import { TtsSegmentLedgerStore, reconcileTtsLedger, segmentKeyForCacheKey } from "./tts-segment-ledger";

let db: DatabaseService | undefined;

function setup(): { ledger: TtsSegmentLedgerStore; cache: TtsChunkCacheStore } {
  db = createTestDatabase();
  return { ledger: new TtsSegmentLedgerStore(db), cache: new TtsChunkCacheStore(db) };
}

async function putCache(cache: TtsChunkCacheStore, cacheKey: string, durationSec = 3): Promise<void> {
  await cache.put({
    key: cacheKey,
    format: "mp3",
    audio: Buffer.from("fake-mp3"),
    durationSec,
    textChars: 20,
    meanVolumeDb: -18,
    maxVolumeDb: -3,
  });
}

afterEach(async () => {
  await db?.onModuleDestroy();
  db = undefined;
});

describe("reconcileTtsLedger", () => {
  it("recovers a crash between cache.put and ledger.done, and resets a stale running row", async () => {
    const { ledger, cache } = setup();
    const keyA = segmentKeyForCacheKey("cache-a");
    const keyB = segmentKeyForCacheKey("cache-b");
    const keyC = segmentKeyForCacheKey("cache-c");
    await ledger.begin("job-1", [
      { key: keyA, position: 0, textChars: 10 },
      { key: keyB, position: 1, textChars: 10 },
      { key: keyC, position: 2, textChars: 10 },
    ]);
    // a finished normally, b crashed after its audio was cached, c crashed mid-request.
    await putCache(cache, "cache-a");
    await ledger.done("job-1", keyA, { cacheKey: "cache-a", durationSec: 3 });
    await putCache(cache, "cache-b");
    await ledger.running("job-1", keyB, 1);
    await ledger.running("job-1", keyC, 1);

    const report = await reconcileTtsLedger(ledger, cache, "job-1");

    expect(report).toMatchObject({ checked: 3, recovered: 1, reset: 1, relinked: 0 });
    const rows = Object.fromEntries((await ledger.list("job-1")).map((row) => [row.key, row]));
    expect(rows[keyA].status).toBe("done");
    expect(rows[keyB].status).toBe("done");
    expect(rows[keyB].source).toBe("cache");
    expect(rows[keyB].durationSec).toBeCloseTo(3);
    expect(rows[keyC].status).toBe("pending");
    expect(rows[keyC].error).toContain("中断");
    expect(await ledger.summary("job-1")).toEqual({ total: 3, pending: 1, running: 0, done: 2, failed: 0, superseded: 0 });
  });

  it("resets a done row whose cached audio was pruned", async () => {
    const { ledger } = setup();
    const key = segmentKeyForCacheKey("cache-gone");
    await ledger.begin("job-2", [{ key, position: 0, textChars: 10 }]);
    await ledger.done("job-2", key, { cacheKey: "cache-gone", durationSec: 3 });

    // No cache entry exists for cache-gone.
    const report = await reconcileTtsLedger(ledger, { get: async () => null, keys: async () => [] }, "job-2");

    expect(report).toMatchObject({ recovered: 0, reset: 1, relinked: 0 });
    expect((await ledger.list("job-2"))[0].status).toBe("pending");
  });

  it("re-links a done row that lost its cache key but whose audio still exists", async () => {
    const { ledger, cache } = setup();
    const key = segmentKeyForCacheKey("cache-relink");
    await ledger.begin("job-3", [{ key, position: 0, textChars: 10 }]);
    // done without a cache_key column (e.g. written by an older build)
    await ledger.done("job-3", key, { durationSec: 3 });
    await putCache(cache, "cache-relink");

    const report = await reconcileTtsLedger(ledger, cache, "job-3");

    expect(report).toMatchObject({ recovered: 0, reset: 0, relinked: 1 });
    const row = (await ledger.list("job-3"))[0];
    expect(row.status).toBe("done");
    expect(row.cacheKey).toBe("cache-relink");
  });

  it("is idempotent: a second pass changes nothing", async () => {
    const { ledger, cache } = setup();
    const key = segmentKeyForCacheKey("cache-x");
    await ledger.begin("job-4", [{ key, position: 0, textChars: 10 }]);
    await putCache(cache, "cache-x");
    await ledger.running("job-4", key, 1);

    expect((await reconcileTtsLedger(ledger, cache, "job-4")).recovered).toBe(1);
    expect(await reconcileTtsLedger(ledger, cache, "job-4")).toMatchObject({ recovered: 0, reset: 0, relinked: 0 });
    expect(await ledger.summary("job-4")).toEqual({ total: 1, pending: 0, running: 0, done: 1, failed: 0, superseded: 0 });
  });
});
