import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PublishWizard } from "./PublishWizard";
import { emptyPublishDraft, usePublishStore } from "../../../stores/publish-store";

const { videogenState, openModal, projectState } = vi.hoisted(() => ({
  videogenState: { jobs: {} as Record<string, unknown>, loadJobs: vi.fn(async () => undefined) },
  openModal: vi.fn(),
  projectState: { hasOpenProject: true, project: { id: "project-one" } },
}));

vi.mock("../../../stores/videogen-jobs-store", () => ({
  useVideogenJobsStore: (selector: (state: typeof videogenState) => unknown) => selector(videogenState),
}));
vi.mock("../../../stores/ui-store", () => ({
  useUIStore: (selector: (state: { openModal: typeof openModal }) => unknown) => selector({ openModal }),
}));
vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: typeof projectState) => unknown) => selector(projectState),
}));
vi.mock("../../../services/server-ai/agents", () => ({
  listUploads: vi.fn(async () => []),
  uploadSourceFile: vi.fn(),
}));

describe("PublishWizard", () => {
  afterEach(() => {
    cleanup();
    usePublishStore.setState({ connectors: [], records: [], draft: emptyPublishDraft(), publishing: false, error: null });
    videogenState.jobs = {};
  });

  it("shows exact target and metadata and requires an explicit authorization acknowledgement", async () => {
    const publishDraft = vi.fn(async () => ({
      id: "record-1",
      platform: "youtube",
      connectorId: "publish-youtube",
      state: "awaiting_manual_confirm",
      title: "标题",
      videoPath: "/media/720.mp4",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    }));
    const onPublished = vi.fn();
    usePublishStore.setState({
      connectors: [{ id: "publish-youtube", label: "YouTube", platform: "youtube", auth: "oauth", ok: true, account: "@demo" }],
      draft: {
        ...emptyPublishDraft(),
        step: 4,
        connectorId: "publish-youtube",
        sourceLabel: "approved-720p.mp4",
        videoPath: "/media/720.mp4",
        title: "标题",
        description: "完整描述",
        tags: "ai, tutorial",
        privacy: "unlisted",
      },
      publishing: false,
      error: null,
      publishDraft,
    } as never);

    render(<PublishWizard onPublished={onPublished} />);
    expect(screen.getByText("@demo")).toBeTruthy();
    expect(screen.getByText("完整描述")).toBeTruthy();
    expect(screen.getByText("ai, tutorial")).toBeTruthy();
    expect(screen.getByText("不公开列出")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "确认发布" });
    expect(submit).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "我已核对发布目标并确认拥有素材授权" }));
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    await waitFor(() => expect(publishDraft).toHaveBeenCalledWith("project-one"));
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("clears the acknowledgement when any confirmation detail changes", async () => {
    usePublishStore.setState({
      connectors: [{ id: "publish-youtube", label: "YouTube", platform: "youtube", auth: "oauth", ok: true, account: "@demo" }],
      draft: {
        ...emptyPublishDraft(),
        step: 4,
        connectorId: "publish-youtube",
        uploadId: "upload-1",
        sourceLabel: "clip.mp4",
        title: "标题",
      },
      publishing: false,
      error: null,
    } as never);
    render(<PublishWizard onPublished={vi.fn()} />);
    const checkbox = screen.getByRole("checkbox", { name: "我已核对发布目标并确认拥有素材授权" });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    usePublishStore.getState().updateDraft({ privacy: "private" });
    await waitFor(() => expect(checkbox).not.toBeChecked());
    expect(screen.getByRole("button", { name: "确认发布" })).toBeDisabled();
  });

  it("lists only approved, eval-passed 720p videogen renditions as publish sources", () => {
    videogenState.jobs = {
      pending: {
        id: "pending",
        state: "done",
        reviewStatus: "pending",
        eval: { passed: true },
        videoUrl: "/review.mp4",
        publishVideoUrl: "/pending-720.mp4",
        plan: { options: { title: "待审片" }, estimatedDurationSec: 3 },
      },
      no720: {
        id: "no720",
        state: "done",
        reviewStatus: "approved",
        eval: { passed: true },
        videoUrl: "/review.mp4",
        plan: { options: { title: "缺少发布版" }, estimatedDurationSec: 3 },
      },
      approved: {
        id: "approved",
        state: "done",
        reviewStatus: "approved",
        eval: { passed: true },
        publishVideoUrl: "/approved-720.mp4",
        plan: { options: { title: "可发布" }, estimatedDurationSec: 3 },
      },
    };
    usePublishStore.setState({
      connectors: [],
      draft: { ...emptyPublishDraft(), step: 1 },
      publishing: false,
      error: null,
    } as never);

    render(<PublishWizard onPublished={vi.fn()} />);
    expect(screen.getByRole("button", { name: /可发布/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /待审片/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /缺少发布版/ })).toBeNull();
  });
});
