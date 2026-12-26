import { beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "../database/testing";
import { MediaReviewService } from "./review.service";

describe("MediaReviewService", () => {
  let service: MediaReviewService;

  beforeEach(() => {
    const db = createTestDatabase();
    service = new MediaReviewService(db);
  });

  it("creates video review items and computes frame from fps automatically", async () => {
    const created = await service.create({
      targetType: "video",
      targetId: "job-1",
      timeSec: 2.5,
      fps: 24,
      segmentIndex: 1,
      contextText: "第二镜旁白",
      category: "文不对画",
      note: "人物服装和上一镜不一致",
    });

    expect(created.id).toBeTruthy();
    expect(created.frame).toBe(60);
    expect(created.round).toBe(1);
    expect(created.status).toBe("open");
    expect(created.segmentIndex).toBe(1);

    const listed = await service.list({ targetType: "video", targetId: "job-1" });
    expect(listed.currentRound).toBe(1);
    expect(listed.counts).toEqual({ total: 1, open: 1, fixed: 0, verified: 0 });
    expect(listed.items[0]?.note).toBe("人物服装和上一镜不一致");
  });

  it("creates audio review items ordered by timestamp within a round", async () => {
    await service.create({
      targetType: "audio",
      targetId: "tts-1",
      timeSec: 12.4,
      category: "错读/多音字",
      note: "一行代码读成了 xíng",
    });
    await service.create({
      targetType: "audio",
      targetId: "tts-1",
      timeSec: 3.2,
      category: "声音不对/变声",
      note: "开头音色偏尖",
    });

    const listed = await service.list({ targetType: "audio", targetId: "tts-1" });
    expect(listed.items.map((item) => item.timeSec)).toEqual([3.2, 12.4]);
    expect(listed.counts.open).toBe(2);
  });

  it("updates item status, marks all fixed for re-review, supports new rounds and deletion", async () => {
    const a = await service.create({
      targetType: "video",
      targetId: "job-2",
      round: 1,
      timeSec: 1.0,
      fps: 24,
      note: "白闪",
    });
    await service.create({
      targetType: "video",
      targetId: "job-2",
      round: 1,
      timeSec: 4.0,
      fps: 24,
      note: "黑屏",
    });

    const marked = await service.markAllFixed({ targetType: "video", targetId: "job-2", round: 1 });
    expect(marked.updated).toBe(2);

    const verified = await service.update(a.id, { status: "verified" });
    expect(verified.status).toBe("verified");

    const r2 = await service.create({
      targetType: "video",
      targetId: "job-2",
      round: 2,
      timeSec: 4.2,
      fps: 24,
      note: "黑屏仍残留 0.2s",
    });
    expect(r2.round).toBe(2);

    const all = await service.list({ targetType: "video", targetId: "job-2" });
    expect(all.currentRound).toBe(2);
    expect(all.counts).toEqual({ total: 3, open: 1, fixed: 1, verified: 1 });

    const round2Only = await service.list({ targetType: "video", targetId: "job-2", round: 2 });
    expect(round2Only.items).toHaveLength(1);

    await service.remove(a.id);
    const afterDelete = await service.list({ targetType: "video", targetId: "job-2" });
    expect(afterDelete.counts.total).toBe(2);
  });

  it("rejects invalid targetType, negative timeSec, and empty note", async () => {
    await expect(
      service.create({ targetType: "image" as never, targetId: "x", timeSec: 0, note: "bad" }),
    ).rejects.toThrow();
    await expect(
      service.create({ targetType: "audio", targetId: "x", timeSec: -1, note: "bad" }),
    ).rejects.toThrow();
    await expect(
      service.create({ targetType: "audio", targetId: "x", timeSec: 1, note: "   " }),
    ).rejects.toThrow();
  });
});
