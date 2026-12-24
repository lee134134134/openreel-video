import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtsController, buildNarrationCues, collectIntegrityIssues } from "./tts.module";
import { TtsSegmentLedgerStore } from "./tts-segment-ledger";
import { TtsChunkCacheStore } from "./tts-chunk-cache";
import { voiceReferenceInfo } from "./indextts2.adapter";
import type { DatabaseService } from "../database/database.module";
import type { StorageService } from "../storage/storage.service";
import { createTestDatabase } from "../database/testing";

function makeController(db: DatabaseService): TtsController {
  return new TtsController(null as never, {} as StorageService, null as never, db, null as never);
}

describe("TTS P1-03 backend helpers", () => {
  it("aligns narration sentence cues to the audio duration", () => {
    const cues = buildNarrationCues("第一句。第二句更长一些！", 10);
    expect(cues).toHaveLength(2);
    expect(cues[0].startTime).toBe(0);
    expect(cues[0].endTime).toBeGreaterThan(0);
    expect(cues[0].endTime).toBeLessThan(cues[1].startTime + 0.01);
    expect(cues[1].endTime).toBe(10);
    expect(cues.map((cue) => cue.index)).toEqual([0, 1]);
    expect(buildNarrationCues("仅一句", 0)).toEqual([]);
  });

  it("flags truncated / dangling text on both raw and normalized input", () => {
    const issues = collectIntegrityIssues({ text: "系统会出现卡顿、阻塞等" });
    expect(issues.some((issue) => issue.code === "dangling_ending")).toBe(true);
    const clean = collectIntegrityIssues({ text: "这是一段完整的话。" });
    expect(clean).toEqual([]);
  });

  it("reports reference-audio configuration per voice", () => {
    const status = voiceReferenceInfo("default", {});
    expect(status.reference).toBeTruthy();
    expect(typeof status.configured).toBe("boolean");
    const mapped = voiceReferenceInfo("女声1", {
      INDEXTTS2_VOICE_MAP: "女声1=/samples/reference.wav",
    } as Record<string, string>);
    expect(mapped.reference).toBe("voice-map");
    expect(mapped.referencePath).toContain("reference.wav");
  });
});

describe("TTS jobs: integrity warnings, cues and retry from failed segment", () => {
  let db: DatabaseService;

  beforeEach(() => {
    db = createTestDatabase();
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("stores integrity warnings on new jobs and exposes them in jobView", async () => {
    const controller = makeController(db);
    const internals = controller as unknown as { enqueue: (id: string) => void };
    internals.enqueue = vi.fn();
    const created = await controller.createJob({ text: "系统会出现卡顿、阻塞等" });
    expect(created.warnings.some((warning) => warning.includes("截断"))).toBe(true);
    const view = controller.job(created.id) as { warnings: string[]; cues: unknown[] };
    expect(view.warnings).toEqual(created.warnings);
    expect(view.cues).toEqual([]);
  });

  it("invalidates cached segments from the failed position on retry", async () => {
    const controller = makeController(db);
    const internals = controller as unknown as {
      jobs: Map<string, Record<string, unknown>>;
      enqueue: (id: string) => void;
    };
    internals.jobs.set("job-retry", {
      id: "job-retry",
      status: "failed",
      chars: 20,
      createdAt: Date.now() - 1000,
      error: "第 2 段失败",
      input: { text: "第一段。第二段。" },
    });
    const enqueueSpy = vi.fn();
    internals.enqueue = enqueueSpy;

    const ledger = new TtsSegmentLedgerStore(db);
    await ledger.begin("job-retry", [
      { key: "k1", position: 0, textChars: 10 },
      { key: "k2", position: 1, textChars: 10 },
    ]);
    await ledger.done("job-retry", "k1", { cacheKey: "cache-k1", durationSec: 2, source: "cache" });
    await ledger.done("job-retry", "k2", { cacheKey: "cache-k2", durationSec: 2, source: "synthesized" });
    const cache = new TtsChunkCacheStore(db);
    await cache.put({ key: "cache-k1", format: "mp3", audio: Buffer.from([1, 2, 3]), durationSec: 2, textChars: 10 });
    await cache.put({ key: "cache-k2", format: "mp3", audio: Buffer.from([4, 5, 6]), durationSec: 2, textChars: 10 });

    const updated = (await controller.retryJob("job-retry", { fromPosition: 1 })) as { status: string };
    expect(updated.status).toBe("queued");
    expect(enqueueSpy).toHaveBeenCalledWith("job-retry");

    const remaining = await cache.keys();
    expect(remaining).toContain("cache-k1");
    expect(remaining).not.toContain("cache-k2");
    const rows = await ledger.list("job-retry");
    expect(rows.find((row) => row.key === "k1")?.status).toBe("done");
    expect(rows.find((row) => row.key === "k2")?.status).toBe("pending");
  });
});
