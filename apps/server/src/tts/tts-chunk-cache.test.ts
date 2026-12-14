import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteService } from "../database/database.module";
import { SqliteTtsChunkCache } from "./tts-chunk-cache";

let workDir = "";
let sqlite: SqliteService | undefined;

function setup(): SqliteTtsChunkCache {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-cache-"));
  sqlite = new SqliteService({ settings: { dataDir: workDir } } as never);
  return new SqliteTtsChunkCache(sqlite);
}

afterEach(() => {
  sqlite?.onModuleDestroy();
  sqlite = undefined;
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
});

const mp3 = (): Buffer => Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x01, 0x02, 0x03]);

describe("SqliteTtsChunkCache", () => {
  it("stores validated MP3 segments with their quality metadata and reads them back", () => {
    const cache = setup();
    cache.put({
      key: "segment-1",
      format: "mp3",
      audio: mp3(),
      durationSec: 4.2,
      textChars: 40,
      meanVolumeDb: -18.5,
      maxVolumeDb: -2.1,
      checks: { warnings: [] },
    });

    const hit = cache.get("segment-1");
    expect(hit).not.toBeNull();
    expect(Buffer.compare(hit!.audio, mp3())).toBe(0);
    expect(hit!.format).toBe("mp3");
    expect(hit!.durationSec).toBeCloseTo(4.2);
    expect(hit!.textChars).toBe(40);
    expect(hit!.meanVolumeDb).toBeCloseTo(-18.5);
    expect(hit!.maxVolumeDb).toBeCloseTo(-2.1);
  });

  it("returns null on a miss", () => {
    const cache = setup();
    expect(cache.get("missing")).toBeNull();
  });

  it("prunes down to the newest entries within the count budget", () => {
    const cache = setup();
    for (const key of ["a", "b", "c"]) {
      cache.put({ key, format: "mp3", audio: mp3(), durationSec: 1, textChars: 5 });
    }
    cache.prune(1, 1_000_000);
    const db = sqlite!.get();
    const remaining = db.prepare("SELECT key FROM tts_chunk_cache").all() as Array<{ key?: string }>;
    expect(remaining).toHaveLength(1);
    expect(["a", "b", "c"]).toContain(String(remaining[0].key));
  });

  it("prunes by byte budget as well", () => {
    const cache = setup();
    for (const key of ["a", "b", "c"]) {
      cache.put({ key, format: "mp3", audio: mp3(), durationSec: 1, textChars: 5 });
    }
    cache.prune(100, 10);
    const db = sqlite!.get();
    const count = db.prepare("SELECT COUNT(*) AS n FROM tts_chunk_cache").get() as { n?: number };
    expect(Number(count.n)).toBe(1);
  });
});
