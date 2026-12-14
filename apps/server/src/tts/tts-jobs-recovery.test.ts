import { describe, it, expect, afterEach, vi } from "vitest";
import { TtsController } from "./tts.module";
import type { SqliteService } from "../database/database.module";
import type { TtsRegistry } from "../registry/registry.module";
import type { StorageService } from "../storage/storage.service";
import type { OpencodeClient } from "../llm/opencode.client";

// TtsController only uses the service as a DI token; the test supplies a fake
// below. Mocking avoids loading node:sqlite through Vite's test transformer.
vi.mock("../database/database.module", () => ({ SqliteService: class {} }));

interface Row {
  id: string;
  status: string;
  record: string;
  created_at: string;
  updated_at: string;
}

/** The small slice of node:sqlite used by TtsController.persistJobs/restoreJobs. */
class FakeDb {
  readonly rows = new Map<string, Row>();

  prepare(sql: string): { run?: (...args: unknown[]) => void; all?: () => unknown[] } {
    if (sql.startsWith("SELECT record FROM tts_jobs")) {
      return { all: () => [...this.rows.values()].map((row) => ({ record: row.record })) };
    }
    if (sql.startsWith("SELECT id FROM tts_jobs")) {
      return { all: () => [...this.rows.keys()].map((id) => ({ id })) };
    }
    if (sql.startsWith("INSERT INTO tts_jobs")) {
      return {
        run: (id, status, record, createdAt, updatedAt) => {
          this.rows.set(String(id), {
            id: String(id),
            status: String(status),
            record: String(record),
            created_at: String(createdAt),
            updated_at: String(updatedAt),
          });
        },
      };
    }
    if (sql.startsWith("DELETE FROM tts_jobs")) {
      return { run: (id) => void this.rows.delete(String(id)) };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }

  exec(sql: string): void {
    if (!["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) throw new Error(`unexpected exec: ${sql}`);
  }
}

describe("TtsController job recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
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
      {} as SqliteService,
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

  it("requeues running jobs from SQLite after a restart instead of losing them", () => {
    // The requeue kick-off is a macrotask; keep it from actually synthesizing.
    vi.useFakeTimers();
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

    const sqlite = {
      get: () => db,
      now: () => new Date().toISOString(),
    } as unknown as SqliteService;
    const controller = new TtsController(
      { list: () => [] } as unknown as TtsRegistry,
      {} as StorageService,
      {} as OpencodeClient,
      sqlite,
      { listRecoverable: () => [] } as never,
    );

    controller.onModuleInit();

    expect(db.rows.get("running-job")?.status).toBe("queued");
    expect(JSON.parse(db.rows.get("running-job")!.record).status).toBe("queued");
    expect(db.rows.get("done-job")?.status).toBe("done");
    expect(db.rows.get("sleep-interrupted")?.status).toBe("queued");
    expect(db.rows.get("permanent-failure")?.status).toBe("failed");
  });

  it("cancels a queued job and resumes it without losing its input", () => {
    vi.useFakeTimers();
    const db = new FakeDb();
    db.rows.set("job-1", {
      id: "job-1",
      status: "running",
      record: JSON.stringify({ id: "job-1", status: "running", chars: 2, createdAt: 1, input: { text: "你好" } }),
      created_at: "1970-01-01T00:00:00.001Z",
      updated_at: "1970-01-01T00:00:00.001Z",
    });
    const sqlite = {
      get: () => db,
      now: () => new Date().toISOString(),
    } as unknown as SqliteService;
    const controller = new TtsController(
      { list: () => [] } as unknown as TtsRegistry,
      {} as StorageService,
      {} as OpencodeClient,
      sqlite,
      { listRecoverable: () => [] } as never,
    );
    controller.onModuleInit();

    const cancelled = controller.cancelJob("job-1") as { status: string; retryable?: boolean };
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.retryable).toBe(true);

    const resumed = controller.retryJob("job-1") as { status: string };
    expect(resumed.status).toBe("queued");
    // The source text is retained, so a resume continues instead of starting over.
    expect(JSON.parse(db.rows.get("job-1")!.record).input).toEqual({ text: "你好" });
  });
});
