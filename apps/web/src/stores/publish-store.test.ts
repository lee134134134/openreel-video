import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyPublishDraft, usePublishStore } from "./publish-store";

const { publishMock } = vi.hoisted(() => ({ publishMock: vi.fn() }));

vi.mock("../services/server-ai/agents", () => ({
  cancelPublishRecord: vi.fn(),
  confirmPublishRecord: vi.fn(),
  getConnectors: vi.fn(),
  getRecordStatus: vi.fn(),
  listRecords: vi.fn(),
  publish: publishMock,
  saveCredentials: vi.fn(),
  startOAuth: vi.fn(),
}));

describe("publish store", () => {
  afterEach(() => {
    publishMock.mockReset();
    usePublishStore.setState({
      connectors: [],
      records: [],
      draft: emptyPublishDraft(),
      loading: false,
      publishing: false,
      error: null,
    });
  });

  it("only sends the exact wizard request after the user confirmed the review step", async () => {
    publishMock.mockResolvedValue({
      id: "record-1",
      platform: "youtube",
      connectorId: "publish-youtube",
      state: "published",
      title: "确认标题",
      videoPath: "/media/approved-720.mp4",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    usePublishStore.setState({
      connectors: [{
        id: "publish-youtube",
        label: "YouTube",
        platform: "youtube",
        auth: "oauth",
        ok: true,
        account: "@demo",
      }],
      draft: {
        ...emptyPublishDraft(),
        step: 4,
        connectorId: "publish-youtube",
        uploadId: "upload-1",
        sourceLabel: "approved-720.mp4",
        title: "确认标题",
        description: "完整描述",
        tags: "AI, 教程",
        privacy: "unlisted",
        scheduledAt: "",
      },
    });

    await usePublishStore.getState().publishDraft("project-one");

    expect(publishMock).toHaveBeenCalledWith(expect.objectContaining({
      connectorId: "publish-youtube",
      projectId: "project-one",
      uploadId: "upload-1",
      title: "确认标题",
      description: "完整描述",
      tags: ["AI", "教程"],
      privacy: "unlisted",
      manualConfirm: true,
    }));
  });
});
