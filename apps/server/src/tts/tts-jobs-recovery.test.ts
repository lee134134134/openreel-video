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

  async get(): Promise<undefined> {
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
      config: { apiKey: "test-key" },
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
      config: { apiKey: "test-key" },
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

  it("continues oral-script generation from the saved section checkpoint", async () => {
    const llm = {
      config: { apiKey: "test-key" },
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
