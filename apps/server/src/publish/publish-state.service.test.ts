import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PublishStateService } from "./publish-state.service";
import type { DatabaseService } from "../database/database.module";
import type { SettingsService } from "../config/settings.module";
import { createTestDatabase } from "../database/testing";

describe("PublishStateService", () => {
  let db: DatabaseService;
  let state: PublishStateService;

  beforeEach(() => {
    db = createTestDatabase();
    const settings = { settings: { secret: "test" } };
    state = new PublishStateService(db, settings as unknown as SettingsService);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("记录失败与成功发布，并按 id 取回", async () => {
    const failed = await state.recordPublish({ connectorId: "publish-x", platform: "x", title: "t", videoPath: "/tmp/v.mp4", error: "缺少凭据字段: apiKey" });
    expect(failed.state).toBe("failed");
    const ok = await state.recordPublish({
      connectorId: "publish-x",
      platform: "x",
      title: "t2",
      videoPath: "/tmp/v.mp4",
      result: { platformPostId: "123", url: "https://x.com/u/status/123", state: "published" },
    });
    expect(ok.platformPostId).toBe("123");
    expect((await state.getRecord(failed.id))?.error).toContain("缺少凭据");
    expect(await state.listRecords()).toHaveLength(2);
  });

  it("合并 plugin 行与 connector 行凭据（connector 后写覆盖）", async () => {
    await state.setCredentials("publish-x", { accessToken: "form-value" });
    await db.run("INSERT INTO plugin_state (manifest_id, enabled, credentials, updated_at) VALUES (?, 1, ?, 'now')", [
      "publish-x",
      JSON.stringify({ accessToken: "plugin-token", refreshToken: "r" }),
    ]);
    expect(await state.getCredentials("publish-x")).toEqual({ accessToken: "form-value", refreshToken: "r" });
  });

  it("envCredentials 读取 OPENREEL_PLUGIN_ 前缀环境变量", () => {
    process.env.OPENREEL_PLUGIN_PUBLISH_DEMO_API_KEY = "env-key";
    try {
      expect(state.envCredentials("publish-demo")).toEqual({ api_key: "env-key" });
      // 无关平台不受影响
      expect(state.envCredentials("publish-other")).toEqual({});
    } finally {
      delete process.env.OPENREEL_PLUGIN_PUBLISH_DEMO_API_KEY;
    }
  });

  it("updateRecord 支持补写状态与错误", async () => {
    const rec = await state.recordPublish({ connectorId: "publish-x", platform: "x", title: "t", videoPath: "/v.mp4" });
    await state.updateRecord(rec.id, { state: "published", platformPostId: "9" });
    expect(await state.getRecord(rec.id)).toMatchObject({ state: "published", platformPostId: "9" });
  });
});
