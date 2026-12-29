import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { RenderQueueService } from "./queue.service";
import { RenderService } from "./render.service";
import { executeRenderJob, type RenderExecutionResult } from "./executors";

vi.mock("./executors", () => ({
  executeRenderJob: vi.fn(),
}));

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await tick();
  }
  throw new Error(message);
}

describe("RenderQueueService durable claims", () => {
  let db: DatabaseService;
  let render: RenderService;
  let queues: RenderQueueService[];

  beforeEach(() => {
    db = createTestDatabase();
    render = new RenderService(db, null as never, null as never);
    queues = [];
    vi.mocked(executeRenderJob).mockReset();
  });

  afterEach(async () => {
    for (const queue of queues) await queue.onModuleDestroy();
    await db.onModuleDestroy();
  });

  function makeQueue(): RenderQueueService {
    const queue = new RenderQueueService(
      render,
      { settings: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } } as never,
      { jobsDir: () => "/tmp/render-queue-test" } as never,
    );
    queues.push(queue);
    return queue;
  }

  it("uses the database claim so two server workers do not execute the same render", async () => {
    let finish!: (value: RenderExecutionResult) => void;
    vi.mocked(executeRenderJob).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const job = await render.create("assemble", { segments: [] });
    const first = makeQueue();
    const second = makeQueue();

    await Promise.all([first.onModuleInit(), second.onModuleInit()]);
    await waitFor(() => vi.mocked(executeRenderJob).mock.calls.length === 1, "render should be claimed once");

    finish({ outputPath: "/tmp/render-queue-test/out.mp4", outputUrl: "/files/out.mp4", warnings: [] });
    await waitFor(async () => (await render.get(job.id))?.state === "done", "claimed render should finish");

    expect(vi.mocked(executeRenderJob)).toHaveBeenCalledTimes(1);
    expect((await render.get(job.id))?.outputUrl).toBe("/files/out.mp4");
  });

  it("releases a claimed render on graceful shutdown for a new worker to resume", async () => {
    vi.mocked(executeRenderJob).mockImplementation((_row, _payload, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    );
    const job = await render.create("assemble", { segments: [] });
    const first = makeQueue();
    await first.onModuleInit();
    await waitFor(() => vi.mocked(executeRenderJob).mock.calls.length === 1, "first worker should start");

    await first.onModuleDestroy();
    expect((await render.get(job.id))?.state).toBe("queued");

    vi.mocked(executeRenderJob).mockResolvedValue({
      outputPath: "/tmp/render-queue-test/out.mp4",
      outputUrl: "/files/out.mp4",
      warnings: [],
    });
    const second = makeQueue();
    await second.onModuleInit();
    await waitFor(async () => (await render.get(job.id))?.state === "done", "replacement worker should resume");

    expect(vi.mocked(executeRenderJob)).toHaveBeenCalledTimes(2);
  });

  it("persists cancellation and prevents an aborted worker from overwriting it", async () => {
    vi.mocked(executeRenderJob).mockImplementation((_row, _payload, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    );
    const job = await render.create("assemble", { segments: [] });
    const queue = makeQueue();
    await queue.onModuleInit();
    await waitFor(() => vi.mocked(executeRenderJob).mock.calls.length === 1, "worker should start");

    expect(await queue.cancel(job.id)).toBe(true);
    await waitFor(async () => (await render.get(job.id))?.state === "cancelled", "cancel should remain persisted");

    expect((await render.get(job.id))?.error).toBe("用户取消渲染");
  });
});
