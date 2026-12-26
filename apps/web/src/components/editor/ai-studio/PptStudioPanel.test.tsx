import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { VideogenJobDTO, VideogenPlan } from "@openreel/plugin-sdk";
import { PptStudioPanel } from "./PptStudioPanel";
import { createVideogenJob } from "../../../services/server-ai/agents";
import { generatePptPlan } from "../../../services/server-ai/ppt";

vi.mock("../../../stores/notification-store", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: { project: { id: string } }) => unknown) =>
    selector({ project: { id: "project-1" } }),
}));

vi.mock("../../../stores/skills-store", () => ({
  useSkillsStore: {
    getState: () => ({ activeSkillInputs: () => [{ id: "fde-video-script" }] }),
  },
}));

const jobStoreMocks = vi.hoisted(() => ({
  upsertJob: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("../../../stores/videogen-jobs-store", () => ({
  useVideogenJobsStore: Object.assign(
    (selector: (state: { jobs: Record<string, unknown> }) => unknown) => selector({ jobs: {} }),
    { getState: () => jobStoreMocks },
  ),
}));

vi.mock("../../../services/server-ai/agents", () => ({
  createVideogenJob: vi.fn(),
  uploadSourceFile: vi.fn(),
}));

vi.mock("../../../services/server-ai/ppt", () => ({
  generatePptPlan: vi.fn(),
}));

const generatePptPlanMock = vi.mocked(generatePptPlan);
const createVideogenJobMock = vi.mocked(createVideogenJob);

const plan = {
  options: { title: "AI 落地路线", aspectRatio: "16:9", fps: 24, resolution: 720, presenter: { position: "right-bottom" } },
  scenes: [
    { index: 0, narration: "开场先给结论", durationSec: 6, visualPrompt: "封面" },
    { index: 1, narration: "第一页讲痛点", durationSec: 8, visualPrompt: "要点" },
  ],
  estimatedDurationSec: 14,
} as unknown as VideogenPlan;

const deck = {
  version: "1.0" as const,
  title: "AI 落地路线",
  theme: "editorial",
  aspectRatio: "16:9" as const,
  slides: [
    { id: "s0", layout: "cover" as const, title: "开场先给结论", bullets: [], narration: "开场先给结论", durationSec: 6 },
    { id: "s1", layout: "bullets" as const, title: "第一页讲痛点", bullets: ["痛点一", "痛点二"], narration: "第一页讲痛点", durationSec: 8 },
  ],
};

const job = {
  id: "job-ppt-1",
  state: "queued",
  progress: 0,
  createdAt: "2026-12-20T00:00:00.000Z",
  plan,
} as unknown as VideogenJobDTO;

describe("PptStudioPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    generatePptPlanMock.mockResolvedValue({ deck, plan });
    createVideogenJobMock.mockResolvedValue(job);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the MD upload, presenter corner and generation controls", () => {
    render(<PptStudioPanel />);
    expect(screen.getByText("PPT 数字人")).toBeTruthy();
    expect(screen.getByRole("button", { name: /上传 MD 文档/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /生成 PPT 数字人方案/ })).toBeTruthy();
    expect(screen.getByPlaceholderText(/上传 \.md 文档/)).toBeTruthy();
    expect(screen.getByLabelText("数字人小窗位置")).toBeTruthy();
    expect(screen.getByRole("button", { name: /上传主播人脸照/ })).toBeTruthy();
  });

  it("turns markdown into a deck preview with per-slide narration and warnings", async () => {
    generatePptPlanMock.mockResolvedValue({ deck, plan, warning: "已降级为确定性拆页" });
    render(<PptStudioPanel />);

    fireEvent.change(screen.getByPlaceholderText(/上传 \.md 文档/), {
      target: { value: "# AI 落地路线\n## 痛点\n- 成本高" },
    });
    fireEvent.click(screen.getByRole("button", { name: /生成 PPT 数字人方案/ }));

    await waitFor(() => expect(generatePptPlanMock).toHaveBeenCalledTimes(1));
    expect(generatePptPlanMock).toHaveBeenCalledWith({
      markdown: "# AI 落地路线\n## 痛点\n- 成本高",
      title: undefined,
      slideCount: 6,
      aspectRatio: "16:9",
      skills: [{ id: "fde-video-script" }],
      presenter: { position: "right-bottom", label: "数字人" },
    });
    await waitFor(() => expect(screen.getByText("已降级为确定性拆页")).toBeTruthy());
    expect(screen.getByText("第一页讲痛点")).toBeTruthy();
    expect(screen.getByText("痛点一")).toBeTruthy();
    expect(screen.getByText(/口播：第一页讲痛点/)).toBeTruthy();
  });

  it("passes the chosen presenter corner to the plan and omits it for pure PPT", async () => {
    render(<PptStudioPanel />);
    fireEvent.change(screen.getByPlaceholderText(/上传 \.md 文档/), {
      target: { value: "# AI 落地路线" },
    });
    fireEvent.change(screen.getByLabelText("数字人小窗位置"), { target: { value: "left-top" } });
    fireEvent.click(screen.getByRole("button", { name: /生成 PPT 数字人方案/ }));
    await waitFor(() => expect(generatePptPlanMock).toHaveBeenCalled());
    expect(generatePptPlanMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ presenter: { position: "left-top", label: "数字人" } }),
    );

    generatePptPlanMock.mockClear();
    fireEvent.change(screen.getByLabelText("数字人小窗位置"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: /生成 PPT 数字人方案/ }));
    await waitFor(() => expect(generatePptPlanMock).toHaveBeenCalled());
    const lastArg = generatePptPlanMock.mock.calls.at(-1)?.[0];
    expect(lastArg?.presenter).toBeUndefined();
  });

  it("queues the generated plan as a videogen job", async () => {
    render(<PptStudioPanel />);
    fireEvent.change(screen.getByPlaceholderText(/上传 \.md 文档/), {
      target: { value: "# AI 落地路线" },
    });
    fireEvent.click(screen.getByRole("button", { name: /生成 PPT 数字人方案/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /创建成片任务/ })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /创建成片任务/ }));

    await waitFor(() => expect(createVideogenJobMock).toHaveBeenCalledWith(plan, undefined, "project-1"));
    expect(jobStoreMocks.upsertJob).toHaveBeenCalledWith(job);
    expect(jobStoreMocks.subscribe).toHaveBeenCalledWith("job-ppt-1");
    await waitFor(() => expect(screen.getByText(/任务 job-ppt/)).toBeTruthy());
  });

  it("warns instead of calling the API when the document is empty", async () => {
    render(<PptStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: /生成 PPT 数字人方案/ }));
    expect(generatePptPlanMock).not.toHaveBeenCalled();
  });
});
