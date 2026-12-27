import { afterEach, describe, expect, it } from "vitest";
import { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { TtsSegmentLedgerStore } from "./tts-segment-ledger";

let db: DatabaseService | undefined;

function setup(): TtsSegmentLedgerStore {
  db = createTestDatabase();
  return new TtsSegmentLedgerStore(db);
}

afterEach(async () => {
  await db?.onModuleDestroy();
  db = undefined;
});

describe("TtsSegmentLedgerStore", () => {
  it("records the plan, then running/done/failed per segment", async () => {
    const ledger = setup();
    await ledger.begin("job-1", [
      { key: "a", position: 0, textChars: 100 },
      { key: "b", position: 1, textChars: 120 },
    ]);
    expect(await ledger.summary("job-1")).toEqual({ total: 2, pending: 2, running: 0, done: 0, failed: 0, superseded: 0 });

    await ledger.running("job-1", "a", 1);
    expect((await ledger.summary("job-1")).running).toBe(1);

    await ledger.done("job-1", "a", {
      cacheKey: "cache-a",
      durationSec: 12.5,
      meanVolumeDb: -18,
      maxVolumeDb: -2,
      source: "synthesized",
      issues: { warnings: [] },
    });
    await ledger.failed("job-1", "b", "质量不合格", { issues: "silent" });

    const summary = await ledger.summary("job-1");
    expect(summary).toEqual({ total: 2, pending: 0, running: 0, done: 1, failed: 1, superseded: 0 });

    const [first, second] = await ledger.list("job-1");
    expect(first.status).toBe("done");
    expect(first.cacheKey).toBe("cache-a");
    expect(first.durationSec).toBeCloseTo(12.5);
    expect(first.meanVolumeDb).toBeCloseTo(-18);
    expect(first.source).toBe("synthesized");
    expect(second.status).toBe("failed");
    expect(second.error).toBe("质量不合格");
  });

  it("keeps finished segments when the same job is planned again (resume)", async () => {
    const ledger = setup();
    await ledger.begin("job-2", [{ key: "a", position: 0, textChars: 50 }]);
    await ledger.done("job-2", "a", { durationSec: 5, source: "cache" });

    // A retry re-registers the same plan; the done row must survive.
    await ledger.begin("job-2", [{ key: "a", position: 0, textChars: 50 }]);
    expect((await ledger.summary("job-2")).done).toBe(1);
    expect((await ledger.list("job-2"))[0].source).toBe("cache");
  });

  it("keeps adaptive-split parents for audit but excludes them from active totals", async () => {
    const ledger = setup();
    await ledger.begin("job-split", [
      { key: "parent", position: 0, textChars: 275 },
      { key: "child", position: 30, textChars: 11 },
    ]);
    await ledger.failed("job-split", "parent", "service interrupted");
    await ledger.supersede("job-split", "parent", "parent replaced by adaptive children");
    await ledger.failed("job-split", "child", "text verification failed");

    expect(await ledger.summary("job-split")).toEqual({
      total: 1,
      pending: 0,
      running: 0,
      done: 0,
      failed: 1,
      superseded: 1,
    });
    const [parent, child] = await ledger.list("job-split");
    expect(parent.status).toBe("superseded");
    expect(parent.error).toBe("parent replaced by adaptive children");
    expect(child.status).toBe("failed");
  });

  it("returns an empty summary for an unknown job", async () => {
    const ledger = setup();
    expect(await ledger.summary("missing")).toEqual({ total: 0, pending: 0, running: 0, done: 0, failed: 0, superseded: 0 });
    expect(await ledger.list("missing")).toEqual([]);
  });
});
