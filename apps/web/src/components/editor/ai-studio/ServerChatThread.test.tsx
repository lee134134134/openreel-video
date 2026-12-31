import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ServerChatThread } from "./ServerChatThread";

const h = vi.hoisted(() => ({
  jobs: {} as Record<string, {
    id: string;
    state: string;
    progress: number;
    createdAt: string;
    updatedAt: string;
  }>,
  cutoff: 0,
  projectId: "project-1",
}));

vi.mock("../../../stores/server-chat-store", () => {
  const state = {
    messages: [],
    plans: [],
    thinking: null,
    error: null,
    clearError: vi.fn(),
    retryLast: vi.fn(),
    sending: false,
    send: vi.fn(),
  };
  return {
    useServerChatStore: (selector: (value: typeof state) => unknown) => selector(state),
  };
});

vi.mock("../../../stores/videogen-jobs-store", () => ({
  useVideogenJobsStore: (selector: (state: {
    jobs: typeof h.jobs;
    jobsCreatedAfterByProject: Record<string, number>;
  }) => unknown) => selector({
    jobs: h.jobs,
    jobsCreatedAfterByProject: { [h.projectId]: h.cutoff },
  }),
  isJobVisibleSince: (job: { createdAt: string; updatedAt: string; state: string }, cutoff: number) => {
    if (!cutoff) return true;
    const createdAt = Date.parse(job.createdAt);
    if (job.state === "queued" || job.state === "running" || job.state === "draft" || job.state === "awaiting_scene_review") {
      return true;
    }
    return Number.isFinite(createdAt) && createdAt >= cutoff;
  },
}));

vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: { project: { id: string } }) => unknown) =>
    selector({ project: { id: h.projectId } }),
}));

vi.mock("../../../stores/videogen-favorites-store", () => {
  const state = { favoriteVideogenJobIds: [] as string[] };
  return {
    useVideogenFavoritesStore: (selector: (value: typeof state) => unknown) => selector(state),
    getState: () => state,
  };
});

vi.mock("./StoryboardPlanCard", () => ({ StoryboardPlanCard: () => null }));
vi.mock("./RenderJobChip", () => ({
  RenderJobChip: ({ job }: { job: { id: string } }) => <div data-testid={`job-${job.id}`}>job</div>,
}));
vi.mock("./RenderedVideoCard", () => ({
  RenderedVideoCard: ({ job }: { job: { id: string } }) => <div data-testid={`job-${job.id}`}>video</div>,
}));

describe("ServerChatThread task focus", () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );

  afterEach(() => {
    cleanup();
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
    h.jobs = {};
    h.cutoff = 0;
  });

  it("shows and scrolls to the exact focused old job while keeping other stale jobs hidden", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    h.cutoff = 2_000;
    h.jobs = {
      focused: {
        id: "focused",
        state: "done",
        progress: 1,
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(1_000).toISOString(),
      },
      stale: {
        id: "stale",
        state: "done",
        progress: 1,
        createdAt: new Date(1_100).toISOString(),
        updatedAt: new Date(1_100).toISOString(),
      },
    };

    render(<ServerChatThread focusedJobId="focused" />);

    expect(screen.getByTestId("job-focused")).toBeInTheDocument();
    expect(screen.queryByTestId("job-stale")).not.toBeInTheDocument();
    expect(document.getElementById("videogen-task-focused")).toHaveAttribute("data-task-focused", "true");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
  });
});
