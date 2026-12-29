import { describe, it, expect, afterEach, vi } from "vitest";
import { TtsController } from "./tts.module";
import type { DatabaseService } from "../database/database.module";
import type { TtsRegistry } from "../registry/registry.module";
import type { StorageService } from "../storage/storage.service";
import type { OpencodeClient } from "../llm/opencode.client";

interface Row {
  id: string;
  status: string;
  record: string;
  created_at: string;
  updated_at: string;
}

/** The small async slice of DatabaseService used by TtsController.persistJobs/restoreJobs. */
class FakeDb {
  readonly rows = new Map<string, Row>();

  async query(sql: string): Promise<unknown[]> {
    if (sql.startsWith("SELECT record FROM tts_jobs")) return [...this.rows.values()].map((row) => ({ record: row.record }));
    if (sql.startsWith("SELECT id FROM tts_jobs")) return [...this.rows.keys()].map((id) => ({ id }));
    if (sql.startsWith("SELECT * FROM tts_job_segments")) return [];
    if (sql.startsWith("SELECT key FROM tts_chunk_cache")) return [];
    throw new Error(`unexpected SQL: ${sql}`);
  }

  async get(sql: string, params: unknown[] = []): Promise<unknown> {
    if (sql.startsWith("SELECT record FROM tts_jobs WHERE id = ?")) {
      const row = this.rows.get(String(params[0]));
      return row ? { record: row.record } : undefined;
    }
    return undefined;
  }

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    if (sql.startsWith("INSERT INTO tts_jobs")) {
      const [id, status, record, createdAt, updatedAt] = params;
      this.rows.set(String(id), {
        id: String(id),
        status: String(status),
        record: String(record),
        created_at: String(createdAt),
        updated_at: String(updatedAt),
      });
      return { changes: 1 };
    }
    if (sql.startsWith("DELETE FROM tts_jobs")) {
      this.rows.delete(String(params[0]));
      return { changes: 1 };
    }
    if (sql.startsWith("DELETE FROM tts_job_segments")) return { changes: 0 };
    throw new Error(`unexpected SQL: ${sql}`);
  }

  async transaction<T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> {
    return fn(this);
  }

  now(): string {
    return new Date().toISOString();
  }
}

function makeController(db: FakeDb, generationJobs: unknown = { listRecoverable: async () => [] }): TtsController {
  const controller = new TtsController(
    { list: () => [] } as unknown as TtsRegistry,
    {} as StorageService,
    {} as OpencodeClient,
    db as unknown as DatabaseService,
    generationJobs as never,
  );
  // Do not let the queue actually synthesize inside the unit test.
  vi.spyOn(controller as unknown as { enqueue(id: string): void }, "enqueue").mockImplementation(() => undefined);
  return controller;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("TtsController job recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the source text when the free models return empty content", async () => {
    const llm = {
      config: { apiKey: "test-key", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn().mockResolvedValue({ content: "" }),
    };
    const controller = new TtsController(
      { list: () => [] } as unknown as TtsRegistry,
      {} as StorageService,
      llm as unknown as OpencodeClient,
      {} as DatabaseService,
      {} as never,
    );
    const generate = (
      controller as unknown as {
        generateOralScript(body: unknown): Promise<{ script: string; warning?: string }>;
      }
    ).generateOralScript.bind(controller);

    const output = await generate({ markdown: "第一段内容。第二段内容。" });

    // Empty model output must not produce "大模型没有返回口播稿".
    expect(output.script).toContain("第一段内容");
    expect(output.warning).toContain("兜底");
  }, 30_000);

  it("reaches a 25k target in the initial parallel wave without serial expansion", async () => {
    const llm = {
      config: { apiKey: "test-key", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
        const user = req.messages.find((message) => message.role === "user")?.content ?? "";
        const target = Number(/约 (\d+) 字/.exec(user)?.[1] ?? 800);
        return { content: "口播内容。".repeat(Math.ceil((target + 100) / 5)).slice(0, target + 100) };
      }),
    };
    const controller = new TtsController(
      { list: () => [] } as unknown as TtsRegistry,
      {} as StorageService,
      llm as unknown as OpencodeClient,
      {} as DatabaseService,
      {} as never,
    );
    const generate = (
      controller as unknown as {
        generateOralScript(body: unknown): Promise<{
          script: string;
          chars: number;
          meetsMinimum: boolean;
          sections: number;
          expansionPasses: number;
          warning?: string;
        }>;
      }
    ).generateOralScript.bind(controller);
    const markdown = Array.from(
      { length: 30 },
      (_, index) => `第 ${index + 1} 段测试正文，用来模拟一篇足够长的文档。`.repeat(4),
    ).join("\n\n");

    const output = await generate({ markdown, minChars: 25_000 });

    expect(output.sections).toBeGreaterThanOrEqual(10);
    expect(output.expansionPasses).toBe(0);
    expect(output.meetsMinimum).toBe(true);
    expect(output.chars).toBeGreaterThanOrEqual(25_000);
    expect(output.warning).toBeUndefined();
    expect(llm.complete.mock.calls.length).toBe(output.sections);
  }, 30_000);

  it("requeues running jobs from the database after a restart instead of losing them", async () => {
    const db = new FakeDb();
    db.rows.set("running-job", {
      id: "running-job",
      status: "running",
      record: JSON.stringify({ id: "running-job", status: "running", chars: 2, createdAt: 1, input: { text: "你好" } }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    db.rows.set("done-job", {
      id: "done-job",
      status: "done",
      record: JSON.stringify({ id: "done-job", status: "done", chars: 2, createdAt: 1, url: "/api/files/uploads/a.mp3" }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    db.rows.set("sleep-interrupted", {
      id: "sleep-interrupted",
      status: "failed",
      record: JSON.stringify({
        id: "sleep-interrupted", status: "failed", chars: 2, createdAt: 1, attempts: 1,
        error: "indexTTS2 服务不可达: socket hang up", input: { text: "你好" },
      }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    db.rows.set("permanent-failure", {
      id: "permanent-failure",
      status: "failed",
      record: JSON.stringify({
        id: "permanent-failure", status: "failed", chars: 2, createdAt: 1, attempts: 1,
        error: "text 不能为空",
      }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    db.rows.set("too-many-consecutive-interruptions", {
      id: "too-many-consecutive-interruptions",
      status: "failed",
      record: JSON.stringify({
        id: "too-many-consecutive-interruptions",
        status: "failed",
        chars: 2,
        createdAt: 1,
        attempts: 12,
        consecutiveAutoResumes: 8,
        error: "indexTTS2 服务不可达: socket hang up",
        input: { text: "你好" },
      }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });

    const controller = makeController(db);
    controller.onModuleInit();
    await flush();

    expect(db.rows.get("running-job")?.status).toBe("queued");
    expect(JSON.parse(db.rows.get("running-job")!.record).status).toBe("queued");
    expect(db.rows.get("done-job")?.status).toBe("done");
    expect(db.rows.get("sleep-interrupted")?.status).toBe("queued");
    expect(db.rows.get("permanent-failure")?.status).toBe("failed");
    expect(db.rows.get("too-many-consecutive-interruptions")?.status).toBe("failed");
  });

  it("persists and returns bounded segment, revision, and take identities with TTS jobs", async () => {
    const db = new FakeDb();
    const controller = makeController(db);

    const created = await controller.createJob({
      text: "这是一段待生成的口播。",
      projectId: "workspace-1",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-3",
    });
    const persisted = JSON.parse(db.rows.get(created.id)!.record);
    const restoredView = controller.job(created.id) as Record<string, unknown>;

    expect(persisted.input).toMatchObject({
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-3",
    });
    expect(restoredView).toMatchObject({
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-3",
    });
  });

  it("persists per-take review status and rejects updates from a different project", async () => {
    const db = new FakeDb();
    const controller = makeController(db);
    const created = await controller.createJob({
      text: "这是一段待审核的口播。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-accepted",
    });
    const jobs = (controller as unknown as { jobs: Map<string, { status: string }> }).jobs;
    jobs.get(created.id)!.status = "done";

    await expect(controller.reviewJob(created.id, {
      projectId: "another-project",
      reviewStatus: "accepted",
    })).rejects.toThrow("不属于当前项目");

    const reviewed = await controller.reviewJob(created.id, {
      projectId: "project-owner",
      reviewStatus: "accepted",
      reviewNote: "  试听通过  ",
    }) as Record<string, unknown>;
    expect(reviewed).toMatchObject({
      id: created.id,
      reviewStatus: "accepted",
      reviewNote: "试听通过",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-accepted",
    });
    expect(reviewed.reviewedAt).toEqual(expect.any(Number));
    expect(JSON.parse(db.rows.get(created.id)!.record)).toMatchObject({
      reviewStatus: "accepted",
      reviewNote: "试听通过",
    });

    const restored = makeController(db);
    restored.onModuleInit();
    await flush();
    expect(restored.job(created.id)).toMatchObject({
      reviewStatus: "accepted",
      reviewNote: "试听通过",
      takeId: "take-accepted",
    });
  });

  it("keeps review status isolated between separate takes of the same segment", async () => {
    const db = new FakeDb();
    const controller = makeController(db);
    const first = await controller.createJob({
      text: "同一段口播。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-one",
    });
    const second = await controller.createJob({
      text: "同一段口播。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-two",
    });
    const jobs = (controller as unknown as { jobs: Map<string, { status: string }> }).jobs;
    jobs.get(first.id)!.status = "done";
    jobs.get(second.id)!.status = "done";

    await controller.reviewJob(first.id, { projectId: "project-owner", reviewStatus: "rejected" });

    expect(controller.job(first.id)).toMatchObject({ reviewStatus: "rejected", takeId: "take-one" });
    expect(controller.job(second.id)).toMatchObject({ reviewStatus: "pending", takeId: "take-two" });
  });

  it("does not allow review of an unfinished job or an unknown review status", async () => {
    const db = new FakeDb();
    const controller = makeController(db);
    const created = await controller.createJob({
      text: "尚未完成的口播。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-pending",
    });

    await expect(controller.reviewJob(created.id, {
      projectId: "project-owner",
      reviewStatus: "accepted",
    })).rejects.toThrow("只有已完成的分段任务可以审核");

    (controller as unknown as { jobs: Map<string, { status: string }> }).jobs.get(created.id)!.status = "done";
    await expect(controller.reviewJob(created.id, {
      projectId: "project-owner",
      reviewStatus: "unknown" as "pending",
    })).rejects.toThrow("审核状态无效");
  });

  it("loads a persisted job from DB when reviewing a job missing from memory", async () => {
    const db = new FakeDb();
    const controller = makeController(db);
    const created = await controller.createJob({
      text: "需要从数据库恢复后再审核。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-db",
    });
    (controller as unknown as { jobs: Map<string, { status: string }> }).jobs.get(created.id)!.status = "done";
    // Simulate in-memory loss (e.g. another process owns the memory map / pruned) while DB still has record.
    const persisted = JSON.parse(db.rows.get(created.id)!.record);
    persisted.status = "done";
    db.rows.set(created.id, { ...db.rows.get(created.id)!, record: JSON.stringify(persisted) });
    (controller as unknown as { jobs: Map<string, unknown> }).jobs.delete(created.id);

    const reviewed = await controller.reviewJob(created.id, {
      projectId: "project-owner",
      reviewStatus: "rejected",
      reviewNote: "发音不自然",
    }) as Record<string, unknown>;

    expect(reviewed).toMatchObject({
      id: created.id,
      reviewStatus: "rejected",
      reviewNote: "发音不自然",
      takeId: "take-db",
    });
  });

  it("persists forceRegenerate on reviewed-segment jobs so a new take bypasses chunk cache", async () => {
    const db = new FakeDb();
    const controller = makeController(db);
    const created = await controller.createJob({
      text: "需要重新生成的新 take。",
      projectId: "project-owner",
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-fresh",
      forceRegenerate: true,
    });

    expect(JSON.parse(db.rows.get(created.id)!.record).input.forceRegenerate).toBe(true);
    expect((controller.job(created.id) as Record<string, unknown>).id).toBe(created.id);
  });

  it("continues oral-script generation from the saved section checkpoint", async () => {
    const llm = {
      config: { apiKey: "test-key", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn(),
    };
    const controller = new TtsController(
      { list: () => [] } as unknown as TtsRegistry,
      {} as StorageService,
      llm as unknown as OpencodeClient,
      {} as DatabaseService,
      {} as never,
    );
    const generate = (
      controller as unknown as {
        generateOralScript(
          body: unknown,
          onProgress?: unknown,
          shouldStop?: unknown,
          checkpoint?: unknown,
          saveCheckpoint?: (state: unknown) => Promise<void>,
        ): Promise<{ script: string }>;
      }
    ).generateOralScript.bind(controller);
    const saved: unknown[] = [];
    const checkpointScript = "检查点中已完成的口播改写。".repeat(1_000);

    const output = await generate(
      { markdown: "原始文档内容。", minChars: 5 },
      undefined,
      undefined,
      { version: 1, phase: "initial", initialParts: [checkpointScript] },
      async (state) => { saved.push(state); },
    );

    expect(output.script).toContain("检查点中已完成的口播改写。");
    expect(llm.complete).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it("cancels a queued job and resumes it without losing its input", async () => {
    const db = new FakeDb();
    db.rows.set("job-1", {
      id: "job-1",
      status: "running",
      record: JSON.stringify({ id: "job-1", status: "running", chars: 2, createdAt: 1, input: { text: "你好" } }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    const controller = makeController(db);
    controller.onModuleInit();
    await flush();

    const cancelled = (await controller.cancelJob("job-1")) as { status: string; retryable?: boolean };
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.retryable).toBe(true);

    const resumed = (await controller.retryJob("job-1")) as { status: string };
    expect(resumed.status).toBe("queued");
    // The source text is retained, so a resume continues instead of starting over.
    expect(JSON.parse(db.rows.get("job-1")!.record).input).toEqual({ text: "你好" });
  });
});
