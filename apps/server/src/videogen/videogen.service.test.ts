import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { VideogenService } from "./videogen.service";
import { areCurrentVideogenScenesApproved } from "./videogen.service";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { writeClipCheckpoint } from "./clip-checkpoint";

const plan: VideogenPlan = {
  options: { title: "Test", aspectRatio: "9:16", fps: 30, resolution: 720 },
  scenes: [],
  estimatedDurationSec: 0,
};

function makeService(
  db: DatabaseService,
  uploadDir: string,
  dependencies: {
    registry?: unknown;
    settings?: unknown;
    render?: unknown;
    ttsRegistry?: unknown;
  } = {},
): VideogenService {
  const storage = {
    uploadDir: () => uploadDir,
    ensureDir: (dir: string) => fs.mkdirSync(dir, { recursive: true }),
    jobsDir: () => path.join(path.dirname(uploadDir), "jobs"),
    resolveDataFile: (relative: string) => path.join(path.dirname(uploadDir), relative),
  };
  return new VideogenService(
    db,
    (dependencies.registry ?? null) as never,
    storage as never,
    (dependencies.settings ?? null) as never,
    (dependencies.render ?? null) as never,
    (dependencies.ttsRegistry ?? null) as never,
    null as never,
  );
}

describe("VideogenService project scoping", () => {
  let db: DatabaseService;
  let service: VideogenService;
  let tempDir: string;

  beforeEach(() => {
    db = createTestDatabase();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-videogen-test-"));
    service = makeService(db, path.join(tempDir, "uploads"));
  });

  afterEach(async () => {
    await db.onModuleDestroy();
    fs.rmSync(tempDir, { recursive: true, force: true });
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
    const awaitingReview = await service.create(plan);
    await service.update(awaitingReview.id, { state: "awaiting_scene_review" });

    expect((await service.listRecoverable()).map((job) => job.id).sort()).toEqual([running.id, queued.id].sort());
  });

  it("keeps scene-review jobs visible to project lists without auto-recovering them", async () => {
    const awaitingReview = await service.create(plan);
    await service.update(awaitingReview.id, { state: "awaiting_scene_review" });

    expect((await service.list("project-1")).map((job) => job.id)).toContain(awaitingReview.id);
    expect((await service.listRecoverable()).map((job) => job.id)).not.toContain(awaitingReview.id);
  });

  it("requires a matching approval fingerprint for every current scene", () => {
    expect(areCurrentVideogenScenesApproved(undefined, 1)).toBe(false);
    expect(areCurrentVideogenScenesApproved([], 0)).toBe(false);
    expect(areCurrentVideogenScenesApproved([
      { index: 0, state: "done", reviewStatus: "approved", clipFingerprint: "a", reviewFingerprint: "a" },
      { index: 1, state: "done", reviewStatus: "approved", clipFingerprint: "b", reviewFingerprint: "old" },
    ], 2)).toBe(false);
    expect(areCurrentVideogenScenesApproved([
      { index: 0, state: "done", reviewStatus: "approved", clipFingerprint: "a", reviewFingerprint: "a" },
      { index: 1, state: "locked", reviewStatus: "approved", clipFingerprint: "b", reviewFingerprint: "b" },
    ], 2)).toBe(true);
  });

  it("invalidates stale per-scene approval against the durable clip checkpoint", async () => {
    const job = await service.create({
      ...plan,
      scenes: [{ index: 0, narration: "测试旁白", durationSec: 1, visualPrompt: "测试画面" }],
    });
    const outDir = path.join(tempDir, "uploads", `videogen-${job.id.slice(0, 8)}`);
    fs.mkdirSync(outDir, { recursive: true });
    const mediaPath = path.join(outDir, "scene-0.png");
    fs.writeFileSync(mediaPath, "image fixture");
    writeClipCheckpoint(path.join(outDir, "clips.json"), {
      "0": { sceneIndex: 0, mediaPath, kind: "image", durationSec: 1 },
    });
    await service.update(job.id, {
      state: "awaiting_scene_review",
      sceneStatus: [{
        index: 0,
        state: "done",
        reviewStatus: "approved",
        clipFingerprint: "stale-fingerprint",
        reviewFingerprint: "stale-fingerprint",
      }],
    });

    await expect(service.reviewScene(job.id, 0, { status: "approved" })).rejects.toThrow("旧审核已失效");
    const refreshed = await service.get(job.id);
    expect(refreshed?.sceneStatus?.[0]?.reviewStatus).toBe("pending");
    expect(refreshed?.sceneStatus?.[0]).not.toHaveProperty("reviewFingerprint");
    expect(refreshed?.sceneStatus?.[0]?.clipFingerprint).not.toBe("stale-fingerprint");
    const approved = await service.reviewScene(job.id, 0, { status: "approved", notes: "画面与脚本一致" });
    expect(approved.sceneStatus?.[0]).toMatchObject({
      reviewStatus: "approved",
      reviewNotes: "画面与脚本一致",
      reviewEvents: [{
        status: "approved",
        notes: "画面与脚本一致",
        fingerprint: refreshed?.sceneStatus?.[0]?.clipFingerprint,
      }],
    });
  });

  it("does not allow composition until all scenes have current approved fingerprints", async () => {
    const job = await service.create({
      ...plan,
      scenes: [
        { index: 0, narration: "第一镜", durationSec: 1, visualPrompt: "画面一" },
        { index: 1, narration: "第二镜", durationSec: 1, visualPrompt: "画面二" },
      ],
    });
    await service.update(job.id, {
      state: "awaiting_scene_review",
      sceneStatus: [
        { index: 0, state: "done", reviewStatus: "approved", clipFingerprint: "a", reviewFingerprint: "a" },
        { index: 1, state: "done", reviewStatus: "pending", clipFingerprint: "b" },
      ],
    });

    await expect(service.composeReviewedScenes(job.id)).rejects.toThrow("所有当前镜头都必须审核通过");
    expect((await service.get(job.id))?.state).toBe("awaiting_scene_review");
  });

  it("runs the real execute gate before composition and preserves unaffected approved scenes", async () => {
    const adapter = {
      id: "test-adapter",
      label: "test adapter",
      spec: { id: "test-adapter", label: "test adapter", type: "video" },
      generateScene: vi.fn(async (scene: { index?: number }, options: { outDir: string }) => {
        const mediaPath = path.join(options.outDir, `scene-${scene.index}.png`);
        fs.writeFileSync(mediaPath, "new image fixture");
        return {
          sceneIndex: scene.index ?? 0,
          mediaPath,
          kind: "image" as const,
          durationSec: 1,
        };
      }),
    };
    const render = { findReusableVideogenCompose: vi.fn() };
    const runService = makeService(db, path.join(tempDir, "uploads"), {
      registry: { resolve: vi.fn(() => adapter) },
      settings: { settings: { ffmpegPath: "unused-ffmpeg", ffprobePath: "unused-ffprobe" } },
      render,
      ttsRegistry: { list: () => [] },
    });
    (runService as unknown as { lastFrame: () => Promise<undefined> }).lastFrame = async () => undefined;

    const job = await runService.create({
      ...plan,
      scenes: [
        { index: 0, narration: "保留已通过镜头", durationSec: 1, visualPrompt: "第一镜" },
        { index: 1, narration: "重新生成镜头", durationSec: 1, visualPrompt: "第二镜" },
      ],
    });
    const outDir = path.join(tempDir, "uploads", `videogen-${job.id.slice(0, 8)}`);
    fs.mkdirSync(outDir, { recursive: true });
    const firstPath = path.join(outDir, "scene-0.png");
    const secondPath = path.join(outDir, "scene-1.png");
    fs.writeFileSync(firstPath, "first image fixture");
    fs.writeFileSync(secondPath, "second image fixture");
    writeClipCheckpoint(path.join(outDir, "clips.json"), {
      "0": { sceneIndex: 0, mediaPath: firstPath, kind: "image", durationSec: 1 },
      "1": { sceneIndex: 1, mediaPath: secondPath, kind: "image", durationSec: 1 },
    });

    const waiting = await runService.execute(job.id);
    expect(waiting?.state).toBe("awaiting_scene_review");
    expect(waiting?.sceneStatus?.map((status) => status.previewUrl)).toEqual([
      `/api/files/uploads/videogen-${job.id.slice(0, 8)}/scene-0.png`,
      `/api/files/uploads/videogen-${job.id.slice(0, 8)}/scene-1.png`,
    ]);
    expect(render.findReusableVideogenCompose).not.toHaveBeenCalled();
    await runService.reviewScene(job.id, 0, { status: "approved" });
    await runService.reviewScene(job.id, 1, { status: "approved" });

    await runService.updateScene(job.id, 1, { visualPrompt: "更新后的第二镜" });
    const regenerated = await runService.execute(job.id);
    expect(regenerated?.state).toBe("awaiting_scene_review");
    expect(adapter.generateScene).toHaveBeenCalledTimes(1);
    expect(adapter.generateScene.mock.calls[0]?.[0].index).toBe(1);
    expect(regenerated?.sceneStatus?.[0]?.reviewStatus).toBe("approved");
    expect(regenerated?.sceneStatus?.[1]?.reviewStatus).toBe("pending");
    const previousTake = regenerated?.sceneStatus?.[1]?.archivedTakes?.[0];
    expect(previousTake?.previewUrl).toContain("/scene-takes/1/");
    expect(previousTake?.fingerprint).toBeTruthy();
    const archivedFile = path.join(
      tempDir,
      "uploads",
      decodeURIComponent(previousTake!.previewUrl!.replace("/api/files/uploads/", "")),
    );
    expect(fs.readFileSync(archivedFile, "utf8")).toBe("second image fixture");
    expect(render.findReusableVideogenCompose).not.toHaveBeenCalled();
  });

  it("refuses approval when a checkpoint asset cannot be safely previewed", async () => {
    const job = await service.create({
      ...plan,
      scenes: [{ index: 0, narration: "外部素材", durationSec: 1, visualPrompt: "外部素材" }],
    });
    const outDir = path.join(tempDir, "uploads", `videogen-${job.id.slice(0, 8)}`);
    const outsidePath = path.join(tempDir, "outside.png");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outsidePath, "external fixture");
    writeClipCheckpoint(path.join(outDir, "clips.json"), {
      "0": { sceneIndex: 0, mediaPath: outsidePath, kind: "image", durationSec: 1 },
    });
    const runService = makeService(db, path.join(tempDir, "uploads"), {
      registry: { resolve: () => ({ id: "test-adapter" }) },
      settings: { settings: { ffmpegPath: "unused-ffmpeg", ffprobePath: "unused-ffprobe" } },
    });
    (runService as unknown as { lastFrame: () => Promise<undefined> }).lastFrame = async () => undefined;

    const waiting = await runService.execute(job.id);
    expect(waiting?.state).toBe("awaiting_scene_review");
    expect(waiting?.sceneStatus?.[0]?.previewUrl).toBeUndefined();
    await expect(runService.reviewScene(job.id, 0, { status: "approved" })).rejects.toThrow("没有安全可用的预览");
  });

  it("invalidates a completed output when a scene's visible content changes, but not for lock-only edits", async () => {
    const job = await service.create({
      ...plan,
      scenes: [{ index: 0, narration: "原旁白", durationSec: 1, visualPrompt: "原画面" }],
    });
    await service.update(job.id, {
      state: "done",
      videoPath: "jobs/old.mp4",
      reviewCutPath: "jobs/old.mp4",
      reviewStatus: "approved",
      sceneStatus: [{
        index: 0,
        state: "done",
        reviewStatus: "approved",
        clipFingerprint: "same",
        reviewFingerprint: "same",
      }],
    });

    await service.updateScene(job.id, 0, { locked: true });
    expect((await service.get(job.id))?.videoUrl).toContain("old.mp4");
    expect((await service.get(job.id))?.sceneStatus?.[0]?.reviewStatus).toBe("approved");

    await service.updateScene(job.id, 0, { visualPrompt: "更新后的画面" });
    const invalidated = await service.get(job.id);
    expect(invalidated?.state).toBe("draft");
    expect(invalidated?.videoUrl).toBeUndefined();
    expect(invalidated?.reviewStatus).toBe("pending");
    expect(invalidated?.sceneStatus?.[0]?.reviewStatus).toBe("pending");
  });
});
