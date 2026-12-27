import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { VideogenService } from "./videogen.service";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";

const plan: VideogenPlan = {
  options: { title: "Test", aspectRatio: "9:16", fps: 30, resolution: 720 },
  scenes: [],
  estimatedDurationSec: 0,
};

function makeService(db: DatabaseService): VideogenService {
  return new VideogenService(db, null as never, null as never, null as never, null as never, null as never, null as never);
}

describe("VideogenService project scoping", () => {
  let db: DatabaseService;
  let service: VideogenService;

  beforeEach(() => {
    db = createTestDatabase();
    service = makeService(db);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("keeps project lists isolated while preserving unassigned legacy jobs in the global list", async () => {
    await service.create(plan, undefined, "p1");
    await service.create(plan, undefined, "p2");
    const legacyDone = await service.create(plan);
    const legacyRunning = await service.create(plan);
    await service.update(legacyDone.id, { state: "done" });
    await service.update(legacyRunning.id, { state: "running" });

    const p1Jobs = await service.list("p1");
    const allJobs = await service.list();

    expect(p1Jobs).toHaveLength(2);
    expect(p1Jobs.map((job) => job.projectId ?? null).sort()).toEqual([null, "p1"].sort());
    expect(p1Jobs.some((job) => job.id === legacyRunning.id)).toBe(true);
    expect(p1Jobs.some((job) => job.id === legacyDone.id)).toBe(false);
    expect(p1Jobs.some((job) => job.projectId === "p2")).toBe(false);
    expect(allJobs).toHaveLength(4);
    expect(allJobs.filter((job) => job.projectId === undefined)).toHaveLength(2);
  });

  it("defaults plans without an aspect ratio to landscape 16:9", async () => {
    const withoutRatio = {
      ...plan,
      options: { ...plan.options, aspectRatio: undefined },
    } as unknown as VideogenPlan;
    const job = await service.create(withoutRatio);
    expect(job.plan.options.aspectRatio).toBe("16:9");
  });

  it("downgrades a legacy VIDEOGEN_RESOLUTION=720 override to the 480p review target", async () => {
    process.env.VIDEOGEN_RESOLUTION = "720";
    try {
      const job = await service.create({
        ...plan,
        options: { ...plan.options, resolution: 1080 },
      });
      expect(job.plan.options.resolution).toBe(480);
    } finally {
      delete process.env.VIDEOGEN_RESOLUTION;
    }
  });

  it("normalizes a 720p plan request to the 480p review canvas", async () => {
    const job = await service.create({
      ...plan,
      options: { ...plan.options, resolution: 720 },
    });
    expect(job.plan.options.resolution).toBe(480);
  });

  it("keeps the plan resolution when VIDEOGEN_RESOLUTION is absent or invalid", async () => {
    process.env.VIDEOGEN_RESOLUTION = "not-a-number";
    try {
      const job = await service.create({
        ...plan,
        options: { ...plan.options, resolution: 1080 },
      });
      expect(job.plan.options.resolution).toBe(1080);
    } finally {
      delete process.env.VIDEOGEN_RESOLUTION;
    }
  });

  it("keeps the continuity bible and per-scene keyframe beats", async () => {
    const job = await service.create({
      ...plan,
      continuityBible: "统一冷蓝晨光，35mm，深色大衣与通勤包",
      scenes: [{
        index: 0,
        narration: "清晨路口",
        durationSec: 3,
        visualPrompt: "行人穿过斑马线",
        beats: ["远景起幅", "镜头推近", "近景落幅"],
      }],
    });
    expect(job.plan.continuityBible).toContain("冷蓝晨光");
    expect(job.plan.scenes[0].beats).toEqual(["远景起幅", "镜头推近", "近景落幅"]);
  });

  it("keeps every scene and long take instead of the old 12-shot/12s caps", async () => {
    const job = await service.create({
      ...plan,
      scenes: Array.from({ length: 20 }, (_, index) => ({
        index,
        narration: `第 ${index} 镜`,
        durationSec: 90,
        visualPrompt: `画面 ${index}`,
      })),
    });
    expect(job.plan.scenes).toHaveLength(20);
    expect(job.plan.scenes[19].durationSec).toBe(90);
    expect(job.plan.estimatedDurationSec).toBe(1800);
  });

  it("create stores project_id and exposes it on the DTO", async () => {
    const job = await service.create(plan, undefined, "p1");

    expect(job.projectId).toBe("p1");
    expect((await service.list("p1")).map((item) => item.id)).toContain(job.id);
  });

  it("listRecoverable returns only queued/running jobs", async () => {
    const running = await service.create(plan);
    const queued = await service.create(plan);
    const done = await service.create(plan);
    await service.update(running.id, { state: "running" });
    await service.update(queued.id, { state: "queued" });
    await service.update(done.id, { state: "done" });

    expect((await service.listRecoverable()).map((job) => job.id).sort()).toEqual([running.id, queued.id].sort());
  });
});
