import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteService } from "../database/database.module";
import { SqliteTtsSegmentLedger } from "./tts-segment-ledger";

let workDir = "";
let sqlite: SqliteService | undefined;

function setup(): SqliteTtsSegmentLedger {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-ledger-"));
  sqlite = new SqliteService({ settings: { dataDir: workDir } } as never);
  return new SqliteTtsSegmentLedger(sqlite);
}

afterEach(() => {
  sqlite?.onModuleDestroy();
  sqlite = undefined;
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
});

describe("SqliteTtsSegmentLedger", () => {
  it("records the plan, then running/done/failed per segment", () => {
    const ledger = setup();
    ledger.begin("job-1", [
      { key: "a", position: 0, textChars: 100 },
      { key: "b", position: 1, textChars: 120 },
    ]);
    expect(ledger.summary("job-1")).toEqual({ total: 2, pending: 2, running: 0, done: 0, failed: 0 });

    ledger.running("job-1", "a", 1);
    expect(ledger.summary("job-1").running).toBe(1);

    ledger.done("job-1", "a", {
      cacheKey: "cache-a",
      durationSec: 12.5,
      meanVolumeDb: -18,
      maxVolumeDb: -2,
      source: "synthesized",
      issues: { warnings: [] },
    });
    ledger.failed("job-1", "b", "质量不合格", { issues: "silent" });

    const summary = ledger.summary("job-1");
    expect(summary).toEqual({ total: 2, pending: 0, running: 0, done: 1, failed: 1 });

    const [first, second] = ledger.list("job-1");
    expect(first.status).toBe("done");
    expect(first.cacheKey).toBe("cache-a");
    expect(first.durationSec).toBeCloseTo(12.5);
    expect(first.meanVolumeDb).toBeCloseTo(-18);
    expect(first.source).toBe("synthesized");
    expect(second.status).toBe("failed");
    expect(second.error).toBe("质量不合格");
  });

  it("keeps finished segments when the same job is planned again (resume)", () => {
    const ledger = setup();
    ledger.begin("job-2", [{ key: "a", position: 0, textChars: 50 }]);
    ledger.done("job-2", "a", { durationSec: 5, source: "cache" });

    // A retry re-registers the same plan; the done row must survive.
    ledger.begin("job-2", [{ key: "a", position: 0, textChars: 50 }]);
    expect(ledger.summary("job-2").done).toBe(1);
    expect(ledger.list("job-2")[0].source).toBe("cache");
  });

  it("returns an empty summary for an unknown job", () => {
    const ledger = setup();
    expect(ledger.summary("missing")).toEqual({ total: 0, pending: 0, running: 0, done: 0, failed: 0 });
    expect(ledger.list("missing")).toEqual([]);
  });
});
