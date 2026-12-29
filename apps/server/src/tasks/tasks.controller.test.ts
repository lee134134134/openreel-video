import { describe, expect, it, vi } from "vitest";
import { TasksController } from "./tasks.controller";

describe("TasksController publish project scope", () => {
  it("returns publish tasks only under the project saved in request audit metadata", async () => {
    const controller = new TasksController(
      { list: vi.fn(async () => []) } as never,
      { list: vi.fn(async () => []) } as never,
      {
        listRecords: vi.fn(async () => [
          {
            id: "publish-one",
            connectorId: "publish-fake",
            state: "awaiting_manual_confirm",
            title: "Project one",
            videoPath: "/media/one.mp4",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            audit: { request: { projectId: "project-one" } },
          },
          {
            id: "publish-two",
            connectorId: "publish-fake",
            state: "awaiting_manual_confirm",
            title: "Project two",
            videoPath: "/media/two.mp4",
            createdAt: "2026-01-02T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
            audit: { request: { projectId: "project-two" } },
          },
          {
            id: "legacy-publish",
            connectorId: "publish-fake",
            state: "published",
            title: "Legacy",
            videoPath: "/media/legacy.mp4",
            createdAt: "2026-01-03T00:00:00.000Z",
            updatedAt: "2026-01-03T00:00:00.000Z",
            audit: { event: "legacy" },
          },
        ]),
      } as never,
      { query: vi.fn(async () => []) } as never,
    );

    const scoped = await controller.list(undefined, undefined, "project-one");
    expect(scoped.items.map((item) => item.id)).toEqual(["publish-one"]);
    expect(scoped.items[0]?.projectId).toBe("project-one");
    expect(scoped.items[0]?.creativeTaskId).toBe("creative:publish:publish-one");
    expect(scoped.items[0]?.target).toEqual({ type: "publish-record", recordId: "publish-one" });

    const unfiltered = await controller.list();
    expect(unfiltered.items.map((item) => item.id)).toContain("legacy-publish");
    expect(unfiltered.items.find((item) => item.id === "legacy-publish")?.projectId).toBeUndefined();
  });
});

describe("TasksController TTS segment targets", () => {
  it("exposes safe segment, revision and take identities from persisted TTS job input", async () => {
    const jobs = [
      {
        id: "tts-segment-job",
        projectId: "project-one",
        status: "done",
        createdAt: 1_700_000_000_000,
        finishedAt: 1_700_000_001_000,
        input: {
          segmentId: "segment-1",
          sourceRevision: "revision-2",
          takeId: "take-3",
        },
      },
      {
        id: "tts-legacy-job",
        projectId: "project-one",
        status: "done",
        createdAt: 1_700_000_000_000,
        input: { segmentId: "../unsafe", takeId: "take-unsafe" },
      },
    ];
    const controller = new TasksController(
      { list: vi.fn(async () => []) } as never,
      { list: vi.fn(async () => []) } as never,
      { listRecords: vi.fn(async () => []) } as never,
      {
        query: vi.fn(async () => jobs.map((job) => ({ record: JSON.stringify(job) }))),
      } as never,
    );

    const result = await controller.list("tts", undefined, "project-one");

    const segmentJob = result.items.find((item) => item.id === "tts-segment-job");
    expect(segmentJob?.target).toEqual({
      type: "tts-segment",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-3",
    });
    expect(segmentJob?.creativeTaskId).toBe("creative:tts:tts-segment-job");
    expect(result.items.find((item) => item.id === "tts-legacy-job")?.target).toBeUndefined();
  });
});

describe("TasksController videogen/render deep-link targets", () => {
  it("exposes deterministic creativeTaskId and scene/render targets", async () => {
    const controller = new TasksController(
      {
        list: vi.fn(async () => [
          {
            id: "video-1",
            state: "awaiting_scene_review",
            progress: 0.4,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:01.000Z",
            projectId: "project-one",
            plan: { options: { title: "Demo" }, scenes: [{}, {}, {}] },
            sceneStatus: [
              { index: 0, reviewStatus: "approved" },
              { index: 1, reviewStatus: "pending" },
            ],
          },
        ]),
      } as never,
      {
        list: vi.fn(async () => [
          {
            id: "render-1",
            state: "running",
            kind: "render",
            progress: 0.2,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:02.000Z",
            projectId: "project-one",
          },
        ]),
      } as never,
      { listRecords: vi.fn(async () => []) } as never,
      { query: vi.fn(async () => []) } as never,
    );

    const result = await controller.list(undefined, undefined, "project-one");
    const video = result.items.find((item) => item.id === "video-1");
    expect(video?.creativeTaskId).toBe("creative:videogen:video-1");
    expect(video?.target).toEqual({ type: "videogen-scene", jobId: "video-1", sceneIndex: 1 });

    const render = result.items.find((item) => item.id === "render-1");
    expect(render?.creativeTaskId).toBe("creative:render:render-1");
    expect(render?.target).toEqual({ type: "render-job", jobId: "render-1" });
  });
});
