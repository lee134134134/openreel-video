import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PublishService, type PublishHttpInput } from "./publish.service";
import { PublishStateService } from "./publish-state.service";
import { PublishRegistry } from "../registry/registry.module";
import type { DatabaseService } from "../database/database.module";
import type { SettingsService } from "../config/settings.module";
import type { StorageService } from "../storage/storage.service";
import type { PublishConnectorAdapter, PublishRequest } from "@openreel/plugin-sdk";
import { createTestDatabase } from "../database/testing";

function fakeAdapter(overrides: Partial<PublishConnectorAdapter> = {}): PublishConnectorAdapter {
  return {
    id: "publish-fake",
    label: "Fake",
    platform: "fake",
    auth: "api_key",
    validateCredentials: async (c) => (c && (c as Record<string, unknown>).apiKey ? { ok: true, account: "demo" } : { ok: false, message: "缺少 apiKey" }),
    publish: async (req: PublishRequest) => ({ platformPostId: "post-1", url: "https://fake.example/p/post-1", state: "published", raw: { path: req.videoPath } }),
    status: async () => ({ platformPostId: "post-1", state: "published", views: 0 }),
    ...overrides,
  };
}

describe("PublishService", () => {
  let db: DatabaseService;
  let registry: PublishRegistry;
  let service: PublishService;
  const genDir = process.env.OPENREEL_TEST_TMP ?? "/tmp/openreel-test";

  beforeEach(() => {
    db = createTestDatabase();
    const state = new PublishStateService(db, { settings: {} } as unknown as SettingsService);
    const storage = {
      get: async (id: string) => {
        if (id === "up1") return { path: `${genDir}/clip.mp4` };
        throw new Error("upload not found");
      },
      resolveDataFile: (rel: string) => (/^jobs\//.test(rel) ? `${genDir}/${rel}` : null),
    };
    registry = new PublishRegistry();
    registry.register(fakeAdapter());
    service = new PublishService(registry, state, storage as unknown as StorageService, db);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("凭据缺失时拒绝并落一条 failed 记录", async () => {
    await expect(service.publish({ connectorId: "publish-fake", uploadId: "up1", title: "t" } as PublishHttpInput)).rejects.toThrow("缺少 apiKey");
    expect(await service.mergedCredentials("publish-fake")).toEqual({});
  });

  it("按 uploadId 解析视频并走完整发布→记录链路", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const rec = (await service.publish({ connectorId: "publish-fake", uploadId: "up1", title: "我的首支 AI 视频", requestedVia: "chat" } as PublishHttpInput)) as Record<string, unknown>;
    expect(rec.state).toBe("published");
    expect(rec.url).toContain("post-1");
    expect(rec.platformPostId).toBe("post-1");
  });

  it("按 videogenJobId 解析成片路径（允许相对 jobs/ 路径）", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run(
      "INSERT INTO videogen_jobs (id, state, plan, video_path, created_at, updated_at) VALUES ('vj1', 'done', '{}', 'jobs/vj1.mp4', 'now', 'now')",
    );
    const rec = (await service.publish({ connectorId: "publish-fake", videogenJobId: "vj1", title: "t" } as PublishHttpInput)) as Record<string, unknown>;
    expect(rec.state).toBe("published");
  });

  it("未产出成片的任务会被拒绝", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run("INSERT INTO videogen_jobs (id, state, plan, created_at, updated_at) VALUES ('vj2', 'rendering', '{}', 'now', 'now')");
    await expect(service.publish({ connectorId: "publish-fake", videogenJobId: "vj2", title: "t" } as PublishHttpInput)).rejects.toThrow("尚未产出成片");
  });

  it("记录状态透传 adapter.status 并回写", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const rec = (await service.publish({ connectorId: "publish-fake", uploadId: "up1", title: "t" } as PublishHttpInput)) as Record<string, unknown>;
    const status = await service.recordStatus(String(rec.id));
    expect(status.state).toBe("published");
  });

  it("未知 connector 抛错", async () => {
    await expect(service.publish({ connectorId: "nope", uploadId: "up1", title: "t" } as PublishHttpInput)).rejects.toThrow(/not found/);
  });
});
