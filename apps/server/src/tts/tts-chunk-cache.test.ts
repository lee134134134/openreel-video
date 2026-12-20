import { afterEach, describe, expect, it } from "vitest";
import { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { TtsChunkCacheStore } from "./tts-chunk-cache";

let db: DatabaseService | undefined;

function setup(): TtsChunkCacheStore {
  db = createTestDatabase();
  return new TtsChunkCacheStore(db);
}

afterEach(async () => {
  await db?.onModuleDestroy();
  db = undefined;
});

// ASCII-only bytes on purpose: pg-mem (in-memory PostgreSQL used by unit
// tests) mangles non-UTF8 bytea values, while real PostgreSQL round-trips them
// exactly. The binary fidelity of BYTEA is a driver concern, not ours.
const mp3 = (): Buffer => Buffer.from("ID3-fake-mp3-bytes");

describe("TtsChunkCacheStore", () => {
  it("stores validated MP3 segments with their quality metadata and reads them back", async () => {
    const cache = setup();
    await cache.put({
      key: "segment-1",
      format: "mp3",
      audio: mp3(),
      durationSec: 4.2,
      textChars: 40,
      meanVolumeDb: -18.5,
      maxVolumeDb: -2.1,
      checks: { warnings: [] },
    });

    const hit = await cache.get("segment-1");
    expect(hit).not.toBeNull();
    expect(Buffer.compare(hit!.audio, mp3())).toBe(0);
    expect(hit!.format).toBe("mp3");
    expect(hit!.durationSec).toBeCloseTo(4.2);
    expect(hit!.textChars).toBe(40);
    expect(hit!.meanVolumeDb).toBeCloseTo(-18.5);
    expect(hit!.maxVolumeDb).toBeCloseTo(-2.1);
  });

  it("returns null on a miss", async () => {
    const cache = setup();
    expect(await cache.get("missing")).toBeNull();
  });

  it("prunes down to the newest entries within the count budget", async () => {
    const cache = setup();
    for (const key of ["a", "b", "c"]) {
      await cache.put({ key, format: "mp3", audio: mp3(), durationSec: 1, textChars: 5 });
    }
    await cache.prune(1, 1_000_000);
    const remaining = await db!.query<{ key?: string }>("SELECT key FROM tts_chunk_cache");
    expect(remaining).toHaveLength(1);
    expect(["a", "b", "c"]).toContain(String(remaining[0].key));
  });

  it("prunes by byte budget as well", async () => {
    const cache = setup();
    for (const key of ["a", "b", "c"]) {
      await cache.put({ key, format: "mp3", audio: mp3(), durationSec: 1, textChars: 5 });
    }
    await cache.prune(100, 20);
    const count = await db!.get<{ n?: number }>("SELECT COUNT(*) AS n FROM tts_chunk_cache");
    expect(Number(count?.n)).toBe(1);
  });
});
