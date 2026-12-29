import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TaskCenterPanel } from "./TaskCenterPanel";
import { listTasks, type UnifiedTask } from "../../../services/server-ai/tasks";

vi.mock("../../../services/server-ai/tasks", () => ({
  listTasks: vi.fn(),
}));

vi.mock("../../../services/server-ai/api", () => ({
  getServerUrl: () => "http://localhost:4000",
}));

vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: { project: { id: string } }) => unknown) =>
    selector({ project: { id: "project-1" } }),
}));

const listTasksMock = vi.mocked(listTasks);

const task: UnifiedTask = {
  id: "video-job-1",
  domain: "videogen",
  kind: "video",
  state: "running",
  status: "running",
  sourceStatus: "running",
  progress: 0.4,
  title: "测试视频任务",
  projectId: "project-1",
  detailUrl: "/api/videogen/jobs/video-job-1",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  availableActions: [],
};

describe("TaskCenterPanel task navigation", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("passes the exact current-project task to the navigation callback", async () => {
    listTasksMock.mockResolvedValueOnce({ items: [task], nextCursor: null });
    const onOpenTask = vi.fn();
    render(<TaskCenterPanel onOpenTask={onOpenTask} />);

    fireEvent.click(await screen.findByRole("button", { name: "打开并定位" }));
    await waitFor(() => expect(onOpenTask).toHaveBeenCalledWith(task));
  });
});
