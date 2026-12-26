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
      summary: { total: 2, pending: 0, running: 0, done: 1, failed: 1 },
      segments: [
        { key: "k1", position: 0, textChars: 60, status: "done", source: "cache" },
        { key: "k2", position: 1, textChars: 60, status: "failed", error: "静音段，质量不合格", attempts: 1 },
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
    expect(screen.getByText(/第 2 段失败：静音段，质量不合格/)).toBeInTheDocument();
    expect(screen.getByText(/文本完整性提示/)).toBeInTheDocument();

    const retryButton = screen.getByRole("button", { name: "从失败分段继续" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(onRetryFromSegment).toHaveBeenCalledWith(baseJob, 1));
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
});
