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
  let publishRequests: PublishRequest[];
  let fakeAccount: string;
  let failNextPublish: boolean;
  const genDir = process.env.OPENREEL_TEST_TMP ?? "/tmp/openreel-test";

  beforeEach(() => {
    db = createTestDatabase();
    publishRequests = [];
    fakeAccount = "demo";
    failNextPublish = false;
    const state = new PublishStateService(db, { settings: {} } as unknown as SettingsService);
    const storage = {
      get: async (id: string) => {
        if (id === "up1") return { path: `${genDir}/clip.mp4` };
        throw new Error("upload not found");
      },
      resolveDataFile: (rel: string) => (/^(?:jobs|uploads)\//.test(rel) ? `${genDir}/${rel}` : null),
    };
    registry = new PublishRegistry();
    registry.register(fakeAdapter({
      validateCredentials: async (credentials) =>
        credentials && (credentials as Record<string, unknown>).apiKey
          ? { ok: true, account: fakeAccount }
          : { ok: false, message: "缺少 apiKey" },
      publish: async (request) => {
        publishRequests.push(request);
        if (failNextPublish) {
          failNextPublish = false;
          throw new Error("temporary platform failure");
        }
        return { platformPostId: "post-1", url: "https://fake.example/p/post-1", state: "published" };
      },
    }));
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
    const rec = (await service.publish({ connectorId: "publish-fake", uploadId: "up1", title: "我的首支 AI 视频", requestedVia: "chat", manualConfirm: true } as PublishHttpInput)) as Record<string, unknown>;
    expect(rec.state).toBe("published");
    expect(rec.url).toContain("post-1");
    expect(rec.platformPostId).toBe("post-1");
  });

  it("按 videogenJobId 解析成片路径（允许相对 jobs/ 路径）", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run(
      "INSERT INTO videogen_jobs (id, state, plan, video_path, review_status, publish_video_path, eval_json, created_at, updated_at) VALUES ('vj1', 'done', '{}', 'jobs/vj1-review.mp4', 'approved', 'jobs/vj1-720.mp4', '{\"passed\":true}', 'now', 'now')",
    );
    const rec = (await service.publish({ connectorId: "publish-fake", videogenJobId: "vj1", title: "t", manualConfirm: true } as PublishHttpInput)) as Record<string, unknown>;
    expect(rec.state).toBe("published");
    expect(rec.videoPath).toContain("vj1-720.mp4");
  });

  it("未通过人工审片的任务会被拒绝", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run("INSERT INTO videogen_jobs (id, state, plan, created_at, updated_at) VALUES ('vj2', 'rendering', '{}', 'now', 'now')");
    await expect(service.publish({ connectorId: "publish-fake", videogenJobId: "vj2", title: "t", manualConfirm: true } as PublishHttpInput)).rejects.toThrow("尚未完成并通过人工审片");
    expect(publishRequests).toHaveLength(0);
  });

  it("requires passing eval and a 720p publish rendition for videogen jobs", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run("INSERT INTO videogen_jobs (id, state, plan, video_path, review_status, publish_video_path, eval_json, created_at, updated_at) VALUES ('vj-eval', 'done', '{}', 'jobs/review.mp4', 'approved', 'jobs/publish.mp4', '{\"passed\":false}', 'now', 'now')");
    await db.run("INSERT INTO videogen_jobs (id, state, plan, video_path, review_status, eval_json, created_at, updated_at) VALUES ('vj-no-720', 'done', '{}', 'jobs/review.mp4', 'approved', '{\"passed\":true}', 'now', 'now')");
    await expect(service.publish({ connectorId: "publish-fake", videogenJobId: "vj-eval", title: "t", manualConfirm: true })).rejects.toThrow("尚未通过自动质量评估");
    await expect(service.publish({ connectorId: "publish-fake", videogenJobId: "vj-no-720", title: "t", manualConfirm: true })).rejects.toThrow("尚未生成 720p 发布版");
    expect(publishRequests).toHaveLength(0);
  });

  it("allows a clip only when it belongs to its approved and evaluated videogen job", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run("INSERT INTO videogen_jobs (id, state, plan, review_status, publish_video_path, eval_json, created_at, updated_at) VALUES ('vj-clip', 'done', '{}', 'approved', 'uploads/videogen-vj-clip/vj-720p.mp4', '{\"passed\":true}', 'now', 'now')");

    await expect(service.publish({
      connectorId: "publish-fake",
      videoPath: "/api/files/uploads/videogen-vj-clip/vj-clip-1-9x16.mp4",
      title: "clip without gate",
      manualConfirm: true,
    })).rejects.toThrow("必须关联已审核并通过质量评估的任务");

    const record = await service.publish({
      connectorId: "publish-fake",
      videoPath: "/api/files/uploads/videogen-vj-clip/vj-clip-1-9x16.mp4",
      qualityGateJobId: "vj-clip",
      title: "gated clip",
      manualConfirm: true,
    }) as Record<string, unknown>;
    expect(record.state).toBe("published");
    expect(record.videoPath).toContain("vj-clip-1-9x16.mp4");
    expect(publishRequests).toHaveLength(1);
    expect(publishRequests[0]?.videoPath).toContain("vj-clip-1-9x16.mp4");
  });

  it("rejects a clip associated with a different job output directory", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    await db.run("INSERT INTO videogen_jobs (id, state, plan, review_status, publish_video_path, eval_json, created_at, updated_at) VALUES ('vj-clip', 'done', '{}', 'approved', 'uploads/videogen-vj-clip/vj-720p.mp4', '{\"passed\":true}', 'now', 'now')");

    await expect(service.publish({
      connectorId: "publish-fake",
      videoPath: "/api/files/uploads/videogen-other/vj-clip-1-9x16.mp4",
      qualityGateJobId: "vj-clip",
      title: "wrong parent",
      manualConfirm: true,
    })).rejects.toThrow("切片文件不属于该任务");
    expect(publishRequests).toHaveLength(0);
  });

  it("stages every connector until explicit confirmation and restores exact request metadata", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const staged = (await service.publish({
      connectorId: "publish-fake",
      projectId: "project-one",
      uploadId: "up1",
      title: "复核标题",
      description: "完整描述",
      tags: ["tag-a", "tag-b"],
      privacy: "unlisted",
      requestedVia: "chat",
    })) as Record<string, unknown>;
    expect(staged.state).toBe("awaiting_manual_confirm");
    expect(publishRequests).toHaveLength(0);
    expect(staged.audit).toMatchObject({
      event: "awaiting_manual_confirm",
      request: {
        connectorId: "publish-fake",
        projectId: "project-one",
        title: "复核标题",
        description: "完整描述",
        tags: ["tag-a", "tag-b"],
        privacy: "unlisted",
        requestedVia: "chat",
        targetAccount: "demo",
      },
    });

    await service.confirm(String(staged.id));
    expect(publishRequests).toHaveLength(1);
    expect(publishRequests[0]).toMatchObject({
      title: "复核标题",
      description: "完整描述",
      tags: ["tag-a", "tag-b"],
      privacy: "unlisted",
      requestedVia: "chat",
    });
  });

  it("keeps otherwise identical publish requests isolated by project id", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const first = await service.publish({
      connectorId: "publish-fake",
      projectId: "project-one",
      uploadId: "up1",
      title: "同名成片",
    });
    const second = await service.publish({
      connectorId: "publish-fake",
      projectId: "project-two",
      uploadId: "up1",
      title: "同名成片",
    }) as { id: string; audit?: unknown };

    expect(second.id).not.toBe((first as { id: string }).id);
    expect(second.audit).toMatchObject({
      request: { projectId: "project-two" },
    });
    expect(publishRequests).toHaveLength(0);
  });

  it("blocks confirmation if the connector account changed after staging", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const staged = await service.publish({
      connectorId: "publish-fake",
      uploadId: "up1",
      title: "账号复核",
      privacy: "private",
    });
    fakeAccount = "another-account";

    await expect(service.confirm(String((staged as { id: string }).id))).rejects.toThrow("连接器目标账号已变化");
    expect(publishRequests).toHaveLength(0);
  });

  it("记录状态透传 adapter.status 并回写", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    const rec = (await service.publish({ connectorId: "publish-fake", uploadId: "up1", title: "t", manualConfirm: true } as PublishHttpInput)) as Record<string, unknown>;
    const status = await service.recordStatus(String(rec.id));
    expect(status.state).toBe("published");
  });

  it("失败记录只在再次显式确认后重试并更新状态", async () => {
    await (service as unknown as { state: PublishStateService }).state.setCredentials("publish-fake", { apiKey: "k" });
    failNextPublish = true;
    await expect(service.publish({
      connectorId: "publish-fake",
      uploadId: "up1",
      title: "确认后重试",
      description: "失败后保留的请求",
      privacy: "private",
      manualConfirm: true,
    })).rejects.toThrow("temporary platform failure");
    const recordsAfterFailure = await (service as unknown as { state: PublishStateService }).state.listRecords();
    const failed = recordsAfterFailure.find((record) => record.title === "确认后重试");
    expect(failed?.state).toBe("failed");
    expect(publishRequests).toHaveLength(1);

    const retried = await service.confirm(String(failed?.id)) as Record<string, unknown>;
    expect(retried.state).toBe("published");
    expect(retried.attemptCount).toBe(2);
    expect(publishRequests).toHaveLength(2);
    expect(publishRequests[1]).toMatchObject({
      title: "确认后重试",
      description: "失败后保留的请求",
      privacy: "private",
    });
  });

  it("未知 connector 抛错", async () => {
    await expect(service.publish({ connectorId: "nope", uploadId: "up1", title: "t" } as PublishHttpInput)).rejects.toThrow(/not found/);
  });
});
