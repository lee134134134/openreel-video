import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";

const mocks = vi.hoisted(() => ({
  reviewScene: vi.fn(),
  regenerateScene: vi.fn(),
  composeReviewedScenes: vi.fn(),
  retryJob: vi.fn(),
  cancelJob: vi.fn(),
  dismissJob: vi.fn(),
  state: {} as Record<string, unknown>,
}));

vi.mock("../../../stores/videogen-jobs-store", () => ({
  useVideogenJobsStore: (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.state),
}));

import { RenderJobChip } from "./RenderJobChip";

function makeJob(sceneReviewStatus: "pending" | "approved" = "pending"): ComponentProps<typeof RenderJobChip>["job"] {
  const fingerprint = "clip-fingerprint";
  return {
    id: "job-review-1",
    state: "awaiting_scene_review",
    progress: 0.5,
    stage: "逐镜审核 · 0/1 镜通过",
    plan: {
      options: { title: "分镜审核测试", aspectRatio: "16:9", fps: 24, resolution: 480 },
      scenes: [{ index: 0, narration: "检查当前镜头", durationSec: 2, visualPrompt: "画面内容" }],
      estimatedDurationSec: 2,
    },
    sceneStatus: [{
      index: 0,
      state: "done",
      reviewStatus: sceneReviewStatus,
      clipFingerprint: fingerprint,
      reviewFingerprint: sceneReviewStatus === "approved" ? fingerprint : undefined,
      previewUrl: "/api/files/videogen-job-rev/scene-0.png",
      previewKind: "image",
    }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as ComponentProps<typeof RenderJobChip>["job"];
}

describe("RenderJobChip scene review", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reviewScene.mockResolvedValue(undefined);
    mocks.regenerateScene.mockResolvedValue(undefined);
    mocks.composeReviewedScenes.mockResolvedValue(undefined);
    mocks.retryJob.mockResolvedValue(undefined);
    mocks.cancelJob.mockResolvedValue(undefined);
    mocks.dismissJob.mockReset();
    mocks.state = {
      reviewScene: mocks.reviewScene,
      regenerateScene: mocks.regenerateScene,
      composeReviewedScenes: mocks.composeReviewedScenes,
      retryJob: mocks.retryJob,
      cancelJob: mocks.cancelJob,
      dismissJob: mocks.dismissJob,
      errors: {},
    };
  });

  it("shows a safe preview and submits a per-scene approval", async () => {
    render(<RenderJobChip job={makeJob()} />);
    expect(screen.getByText("逐镜审核 · 0/1 镜通过")).toBeInTheDocument();
    expect(screen.getByAltText("第 1 镜预览")).toHaveAttribute("src", "/api/files/videogen-job-rev/scene-0.png");

    fireEvent.change(screen.getByRole("textbox", { name: "第 1 镜退回说明" }), {
      target: { value: "请调整镜头节奏" },
    });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await waitFor(() =>
      expect(mocks.reviewScene).toHaveBeenCalledWith("job-review-1", 0, "rejected", "请调整镜头节奏"),
    );
  });

  it("only enables composition when every scene has a current approved fingerprint", () => {
    const pending = render(<RenderJobChip job={makeJob()} />);
    expect(screen.getByRole("button", { name: "全部当前镜头通过后才能合成" })).toBeDisabled();
    pending.rerender(<RenderJobChip job={makeJob("approved")} />);
    const compose = screen.getByRole("button", { name: "全部通过，开始合成 480p 审片版" });
    expect(compose).toBeEnabled();
    fireEvent.click(compose);
    expect(mocks.composeReviewedScenes).toHaveBeenCalledWith("job-review-1");
  });

  it("keeps an archived previous take locatable after regeneration", () => {
    const job = makeJob();
    job.sceneStatus![0]!.archivedTakes = [{
      fingerprint: "old-fingerprint",
      archivedAt: "2026-12-29T12:00:00.000Z",
      previewUrl: "/api/files/videogen-job-rev/scene-takes/0/old/media.png",
      previewKind: "image",
    }];

    render(<RenderJobChip job={job} />);
    fireEvent.click(screen.getByText("旧 take（1）"));
    expect(screen.getByRole("link", { name: /查看旧 take/ })).toHaveAttribute(
      "href",
      "/api/files/videogen-job-rev/scene-takes/0/old/media.png",
    );
  });
});
