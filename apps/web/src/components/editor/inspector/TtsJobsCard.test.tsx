import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TtsJobsCard } from "./TtsJobsCard";
import type { TtsJobSummary } from "./hooks/useTtsJobs";
import { getTtsJobSegments } from "../../../services/server-ai/tts";

vi.mock("../../../services/server-ai/tts", () => ({
  getTtsJobSegments: vi.fn(),
}));

const getSegmentsMock = vi.mocked(getTtsJobSegments);

const baseJob: TtsJobSummary = {
  id: "job-1",
  status: "failed",
  chars: 120,
  progress: 0.5,
  chunkDone: 1,
  chunkTotal: 2,
  elapsedSec: 30,
  error: "第 2 段质量不合格",
  retryable: true,
  cancellable: false,
  attempts: 1,
  warnings: ["文本缺少句末标点，可能未完整收尾"],
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
};

describe("TtsJobsCard", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows cache hits, failed segment reasons and retries from the failed segment", async () => {
    getSegmentsMock.mockResolvedValue({
      summary: { total: 2, pending: 0, running: 0, done: 1, failed: 1, superseded: 1 },
      segments: [
        { key: "parent", position: 0, textChars: 275, status: "superseded", error: "父分段已拆分" },
        { key: "k1", position: 29, textChars: 60, status: "done", source: "cache" },
        { key: "k2", position: 30, textChars: 11, status: "failed", error: "文本校验未通过", attempts: 1 },
      ],
    });
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const onRetryFromSegment = vi.fn().mockResolvedValue(undefined);
    render(
      <TtsJobsCard
        jobs={[baseJob]}
        onLoad={vi.fn()}
        onRetry={onRetry}
        onRetryFromSegment={onRetryFromSegment}
        onCancel={vi.fn()}
      />,
    );

    expect(await screen.findByText(/缓存命中 1 段/)).toBeInTheDocument();
    expect(screen.getByText(/自动拆分 1 个父段/)).toBeInTheDocument();
    expect(screen.getByText(/第 31 段失败：文本校验未通过/)).toBeInTheDocument();
    expect(screen.getByText(/文本完整性提示/)).toBeInTheDocument();

    const retryButton = screen.getByRole("button", { name: "从失败分段继续" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(onRetryFromSegment).toHaveBeenCalledWith(baseJob, 30));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("falls back to normal retry when no failed segments are available", async () => {
    getSegmentsMock.mockResolvedValue({
      summary: { total: 0, pending: 0, running: 0, done: 0, failed: 0 },
      segments: [],
    });
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <TtsJobsCard
        jobs={[{ ...baseJob, status: "cancelled" }]}
        onLoad={vi.fn()}
        onRetry={onRetry}
        onCancel={vi.fn()}
      />,
    );
    const retryButton = await screen.findByRole("button", { name: "继续生成" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(onRetry).toHaveBeenCalled());
  });

  it("highlights and scrolls the focused task even when it is not otherwise recent", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    getSegmentsMock.mockResolvedValue({
      summary: { total: 0, pending: 0, running: 0, done: 0, failed: 0 },
      segments: [],
    });
    const focused = { ...baseJob, id: "older-job", status: "done" as const, url: "/older.mp3" };
    render(
      <TtsJobsCard
        jobs={[focused]}
        focusedJobId="older-job"
        onLoad={vi.fn()}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("已定位到此配音任务")).toBeInTheDocument();
    expect(document.getElementById("tts-task-older-job")).toHaveAttribute("data-task-focused", "true");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
  });

  it("retries from the latest failed leaf when an old adaptive parent is also marked failed", async () => {
    getSegmentsMock.mockResolvedValue({
      summary: { total: 31, pending: 21, running: 0, done: 8, failed: 2 },
      segments: [
        { key: "old-parent", position: 0, textChars: 275, status: "failed", error: "socket hang up" },
        { key: "cached-sibling", position: 29, textChars: 60, status: "done", source: "cache" },
        { key: "failed-leaf", position: 30, textChars: 11, status: "failed", error: "text mismatch" },
      ],
    });
    const onRetryFromSegment = vi.fn().mockResolvedValue(undefined);
    render(
      <TtsJobsCard
        jobs={[baseJob]}
        onLoad={vi.fn()}
        onRetry={vi.fn()}
        onRetryFromSegment={onRetryFromSegment}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "从失败分段继续" }));
    await waitFor(() => expect(onRetryFromSegment).toHaveBeenCalledWith(baseJob, 30));
  });
});
