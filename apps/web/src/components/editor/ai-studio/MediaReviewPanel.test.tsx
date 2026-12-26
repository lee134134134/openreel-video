import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaReviewItemDTO } from "@openreel/plugin-sdk";
import { MediaReviewPanel } from "./MediaReviewPanel";
import { formatReviewExportText, formatReviewPositionBadge, formatReviewTimecode } from "./media-review-format";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  markFixed: vi.fn(),
}));

vi.mock("../../../services/server-ai/review", () => ({
  listMediaReviewItems: mocks.list,
  createMediaReviewItem: mocks.create,
  updateMediaReviewItem: mocks.update,
  deleteMediaReviewItem: mocks.remove,
  markAllReviewItemsFixed: mocks.markFixed,
}));

describe("media-review-format", () => {
  it("formats video timecode with frame and scene badge", () => {
    expect(formatReviewTimecode(62.5, "video")).toBe("01:02.500");
    expect(
      formatReviewPositionBadge({
        targetType: "video",
        timeSec: 2.5,
        frame: 60,
        fps: 24,
        segmentIndex: 1,
      }),
    ).toBe("00:02.500 | 第 60 帧 | 第 2 镜");
  });

  it("exports unresolved items cleanly for pasting to project revision", () => {
    const items: MediaReviewItemDTO[] = [
      {
        id: "1",
        targetType: "audio",
        targetId: "tts-draft:p1",
        round: 1,
        timeSec: 12.4,
        segmentIndex: 2,
        contextText: "这里写了一行代码。",
        category: "错读/多音字",
        note: "一行读成了 xíng",
        status: "open",
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
      {
        id: "2",
        targetType: "audio",
        targetId: "tts-draft:p1",
        round: 1,
        timeSec: 3,
        category: "杂音/爆音",
        note: "已修复项",
        status: "verified",
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
    ];
    const text = formatReviewExportText({
      targetType: "audio",
      targetId: "tts-draft:p1",
      title: "口播测试",
      round: 1,
      items,
      onlyUnresolved: true,
    });
    expect(text).toContain("【音频审核二次修改清单】");
    expect(text).toContain("00:12.40 | 第 3 句");
    expect(text).toContain("一行读成了 xíng");
    expect(text).not.toContain("已修复项");
  });
});

describe("MediaReviewPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue({
      targetType: "video",
      targetId: "job-1",
      currentRound: 1,
      counts: { total: 0, open: 0, fixed: 0, verified: 0 },
      items: [],
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("records a frame issue, seeks on click, copies full brief, and enters round 2", async () => {
    const created: MediaReviewItemDTO = {
      id: "item-1",
      targetType: "video",
      targetId: "job-1",
      round: 1,
      timeSec: 2.5,
      frame: 60,
      fps: 24,
      segmentIndex: 1,
      contextText: "第二镜台词",
      category: "换脸/不一致",
      note: "主角头发颜色变了",
      status: "open",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
    };
    mocks.create.mockResolvedValue(created);
    mocks.markFixed.mockResolvedValue({ updated: 1 });
    const seekTo = vi.fn();

    render(
      <MediaReviewPanel
        targetType="video"
        targetId="job-1"
        title="测试成片"
        fps={24}
        currentTimeSec={2.5}
        durationSec={10}
        getCurrentTime={() => 2.5}
        seekTo={seekTo}
        resolveContext={() => ({ segmentIndex: 1, contextText: "第二镜台词" })}
      />,
    );

    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("video", "job-1"));
    fireEvent.click(screen.getByText("换脸/不一致"));
    fireEvent.change(screen.getByLabelText("问题帧说明"), { target: { value: "主角头发颜色变了" } });
    fireEvent.click(screen.getByText("记录"));

    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      targetType: "video",
      targetId: "job-1",
      round: 1,
      timeSec: 2.5,
      frame: 60,
      fps: 24,
      segmentIndex: 1,
      category: "换脸/不一致",
      note: "主角头发颜色变了",
    }));

    const badge = await screen.findByText("00:02.500 | 第 60 帧 | 第 2 镜");
    fireEvent.click(badge);
    expect(seekTo).toHaveBeenCalledWith(2.5);

    fireEvent.click(screen.getByText("一键复制全部问题"));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1));
    const copiedText = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(copiedText).toContain("第 60 帧");
    expect(copiedText).toContain("主角头发颜色变了");

    fireEvent.click(screen.getByText(/重新审片/));
    await waitFor(() => expect(mocks.markFixed).toHaveBeenCalledWith({ targetType: "video", targetId: "job-1" }));
    expect(await screen.findByText("第 2 轮")).toBeTruthy();
    expect(screen.getByText("已改待复核")).toBeTruthy();
  });
});
