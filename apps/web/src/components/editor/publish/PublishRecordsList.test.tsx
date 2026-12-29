import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PublishRecordsList } from "./PublishRecordsList";

interface TestPublishRecord {
  id: string;
  platform: string;
  connectorId: string;
  state: string;
  title: string;
  videoPath: string;
  createdAt: string;
  updatedAt: string;
  audit?: unknown;
}

const { publishState } = vi.hoisted(() => ({
  publishState: {
    records: [] as TestPublishRecord[],
    refreshRecord: vi.fn(async () => undefined),
    confirmRecord: vi.fn(async () => undefined),
    cancelRecord: vi.fn(async () => undefined),
  },
}));

vi.mock("../../../stores/publish-store", () => ({
  usePublishStore: (selector: (state: typeof publishState) => unknown) => selector(publishState),
}));

function makeRecord(audit?: unknown): TestPublishRecord {
  return {
    id: "record-1",
    platform: "YouTube",
    connectorId: "publish-youtube",
    state: "awaiting_manual_confirm",
    title: "复核标题",
    videoPath: "/media/720.mp4",
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    audit,
  };
}

describe("PublishRecordsList", () => {
  afterEach(() => {
    cleanup();
    publishState.records = [];
    publishState.confirmRecord.mockReset();
    publishState.cancelRecord.mockReset();
    publishState.refreshRecord.mockReset();
    vi.restoreAllMocks();
  });

  it("shows the recorded account and exact metadata before an explicit confirm call", async () => {
    publishState.records = [makeRecord({
      event: "awaiting_manual_confirm",
      request: {
        connectorId: "publish-youtube",
        targetAccount: "@demo",
        title: "复核标题",
        description: "完整描述",
        tags: ["AI", "教程"],
        privacy: "unlisted",
        uploadId: "up-1",
      },
    })];
    const confirmDialog = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<PublishRecordsList />);

    expect(screen.getByText(/账号：@demo/)).toBeTruthy();
    expect(screen.getByText(/隐私：不公开列出/)).toBeTruthy();
    expect(screen.getByText(/描述：完整描述/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "复核并发布" }));

    await waitFor(() => expect(publishState.confirmRecord).toHaveBeenCalledWith("record-1"));
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("账号：@demo");
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("标签：AI、教程");
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("隐私：不公开列出");
  });

  it("does not offer confirmation for legacy records without stored request metadata", () => {
    publishState.records = [makeRecord()];
    render(<PublishRecordsList />);
    expect(screen.getByText(/旧记录缺少待确认元数据/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "复核并发布" })).toBeNull();
    expect(publishState.confirmRecord).not.toHaveBeenCalled();
  });

  it("requires a fresh explicit confirmation before retrying a failed publish", async () => {
    publishState.records = [{
      ...makeRecord({
        event: "failed",
        request: {
          connectorId: "publish-youtube",
          targetAccount: "@demo",
          title: "复核标题",
          description: "完整描述",
          tags: ["AI"],
          privacy: "private",
          uploadId: "up-1",
        },
      }),
      state: "failed",
    }];
    const confirmDialog = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<PublishRecordsList />);

    fireEvent.click(screen.getByRole("button", { name: "确认后重试" }));
    await waitFor(() => expect(publishState.confirmRecord).toHaveBeenCalledWith("record-1"));
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("确认按以下设置重新提交失败的发布");
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("隐私：私密");
    expect(confirmDialog.mock.calls[0]?.[0]).toContain("账号：@demo");
  });
});
