import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AIStudioPanel } from "./AIStudioPanel";

const jobStoreMocks = vi.hoisted(() => ({
  loadJobs: vi.fn(),
  loadJob: vi.fn(),
  resetJobs: vi.fn(),
  startNewConversation: vi.fn(),
}));

vi.mock("./chat/ChatModeSwitch", () => ({ ChatModeSwitch: () => <div data-testid="chat-mode-switch" /> }));
vi.mock("./ServerUnreachableBanner", () => ({ ServerUnreachableBanner: () => null }));
vi.mock("./ServerChatThread", () => ({
  ServerChatThread: ({ focusedJobId }: { focusedJobId?: string }) => (
    <div data-testid="video-thread" data-focused-job-id={focusedJobId ?? ""} />
  ),
}));
vi.mock("./ServerChatComposer", () => ({
  ServerChatComposer: () => {
    const [mountId] = useState(() => Math.random());
    return <div data-testid="video-composer" data-mount={String(mountId)} />;
  },
}));
vi.mock("../inspector/TextToSpeechPanel", () => ({
  TextToSpeechPanel: ({
    newSessionNonce = 0,
    focusedJobId,
    focusedTarget,
  }: {
    newSessionNonce?: number;
    focusedJobId?: string;
    focusedTarget?: { type: string; segmentId: string; sourceRevision?: string; takeId?: string };
  }) => (
    <div
      data-testid="tts-panel"
      data-nonce={String(newSessionNonce)}
      data-focused-job-id={focusedJobId ?? ""}
      data-focused-segment-id={focusedTarget?.segmentId ?? ""}
      data-focused-take-id={focusedTarget?.takeId ?? ""}
    />
  ),
}));
vi.mock("./DigitalHumanStudioPanel", () => ({
  DigitalHumanStudioPanel: ({ newSessionNonce = 0 }: { newSessionNonce?: number }) => (
    <div data-testid="digital-human-panel" data-nonce={String(newSessionNonce)} />
  ),
}));
vi.mock("./ReferenceLibraryPanel", () => ({
  ReferenceLibraryPanel: () => {
    const [mountId] = useState(() => Math.random());
    return <div data-testid="remix-panel" data-mount={String(mountId)} />;
  },
}));

vi.mock("./TaskCenterPanel", () => ({
  TaskCenterPanel: ({
    onOpenTask,
  }: {
    onOpenTask?: (task: {
      id: string;
      domain: string;
      projectId: string;
      target?: { type: string; segmentId: string; sourceRevision?: string; takeId?: string };
    }) => void;
  }) => (
    <div data-testid="task-center">
      <button
        type="button"
        onClick={() => onOpenTask?.({ id: "video-job-1", domain: "videogen", projectId: "project-1" })}
      >
        定位视频任务
      </button>
      <button
        type="button"
        onClick={() => onOpenTask?.({
          id: "tts-job-1",
          domain: "tts",
          projectId: "project-1",
          target: { type: "tts-segment", segmentId: "segment-1", sourceRevision: "revision-1", takeId: "take-1" },
        })}
      >
        定位配音任务
      </button>
      <button
        type="button"
        onClick={() => onOpenTask?.({ id: "foreign-job", domain: "videogen", projectId: "project-other" })}
      >
        定位其他项目任务
      </button>
    </div>
  ),
}));

vi.mock("../../../stores/notification-store", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("../../../stores/server-chat-store", () => {
  const state = {
    health: { ok: true },
    checkingHealth: false,
    checkHealth: vi.fn(async () => ({ ok: false })),
    startNewChat: vi.fn(() => ({ archived: false })),
    sending: false,
    syncProject: vi.fn(),
    messages: [],
    plans: [],
    sessionId: null as string | null,
  };
  const hook = (selector: (snapshot: typeof state) => unknown) => selector(state);
  return { useServerChatStore: Object.assign(hook, { setState: vi.fn() }) };
});

vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: { project: { id: string } }) => unknown) =>
    selector({ project: { id: "project-1" } }),
}));

vi.mock("../../../stores/skills-store", () => ({
  useSkillsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      customSkills: [],
      enabled: { video: ["fde-video-script"], tts: ["fde-oral-script"], oral: [], general: ["fde-quality-gate"] },
      toggleSkill: vi.fn(),
    }),
}));

vi.mock("../../../stores/videogen-jobs-store", () => ({
  useVideogenJobsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector(jobStoreMocks),
}));

vi.mock("../inspector/hooks/useTtsJobs", () => ({
  useTtsJobs: () => ({ activeJobs: [] }),
}));

vi.mock("../../../services/server-ai/agents", () => ({
  createAgentSession: vi.fn(async () => ({ id: "session-1" })),
}));

describe("AIStudioPanel unified creation entry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("exposes exactly three top-level creation entries and defaults to video generation", () => {
    render(<AIStudioPanel />);
    const labels = ["视频生成", "音频生成", "爆款视频复刻"];
    for (const label of labels) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "文章转语音" })).toBeNull();
    expect(screen.queryByRole("button", { name: "参考拆解" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PPT + 口播" })).toBeNull();
    expect(screen.queryByRole("button", { name: "口播配音" })).toBeNull();
    expect(screen.queryByRole("button", { name: "数字人口播" })).toBeNull();
    expect(screen.getByRole("button", { name: "视频生成" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("video-thread")).toBeTruthy();
    expect(screen.getByTestId("video-composer")).toBeTruthy();
  });

  it("switches between audio, the nested digital-human video mode and remix", () => {
    render(<AIStudioPanel />);

    fireEvent.click(screen.getByRole("button", { name: "音频生成" }));
    expect(screen.getByTestId("tts-panel")).toBeTruthy();
    expect(screen.queryByTestId("video-thread")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "视频生成" }));
    fireEvent.click(screen.getByRole("button", { name: "数字人视频" }));
    expect(screen.getByTestId("digital-human-panel")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "爆款视频复刻" }));
    expect(screen.getByTestId("remix-panel")).toBeTruthy();
  });

  it("starts a fresh video page from 新增 without relying on the old header button", async () => {
    render(<AIStudioPanel />);
    const beforeMount = screen.getByTestId("video-composer").getAttribute("data-mount");

    fireEvent.click(screen.getByRole("button", { name: "新增" }));

    await waitFor(() => expect(jobStoreMocks.startNewConversation).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.getByTestId("video-composer").getAttribute("data-mount")).not.toBe(beforeMount),
    );
  });

  it("opens a clean article session from the shared 新增 button", () => {
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "音频生成" }));
    expect(screen.getByTestId("tts-panel").getAttribute("data-nonce")).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "新增" }));

    expect(screen.getByTestId("tts-panel").getAttribute("data-nonce")).toBe("1");
  });

  it("resets the digital human workspace from the shared 新增 button", () => {
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "视频生成" }));
    fireEvent.click(screen.getByRole("button", { name: "数字人视频" }));
    expect(screen.getByTestId("digital-human-panel").getAttribute("data-nonce")).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "新增" }));

    expect(screen.getByTestId("digital-human-panel").getAttribute("data-nonce")).toBe("1");
  });

  it("remounts the remix workspace as a clean page from the shared 新增 button", () => {
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "爆款视频复刻" }));
    const beforeMount = screen.getByTestId("remix-panel").getAttribute("data-mount");

    fireEvent.click(screen.getByRole("button", { name: "新增" }));

    expect(screen.getByTestId("remix-panel").getAttribute("data-mount")).not.toBe(beforeMount);
  });

  it("opens and focuses the exact video job without replacing other store jobs", async () => {
    jobStoreMocks.loadJob.mockResolvedValueOnce({
      id: "video-job-1",
      projectId: "project-1",
    });
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    fireEvent.click(screen.getByRole("button", { name: "定位视频任务" }));

    await waitFor(() => expect(jobStoreMocks.loadJob).toHaveBeenCalledWith("video-job-1", "project-1"));
    expect(await screen.findByTestId("video-thread")).toHaveAttribute("data-focused-job-id", "video-job-1");
    expect(screen.queryByTestId("task-center")).toBeNull();
  });

  it("opens and focuses the exact TTS job from Task Center", async () => {
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    fireEvent.click(screen.getByRole("button", { name: "定位配音任务" }));

    expect(await screen.findByTestId("tts-panel")).toHaveAttribute("data-focused-job-id", "tts-job-1");
    expect(screen.getByTestId("tts-panel")).toHaveAttribute("data-focused-segment-id", "segment-1");
    expect(screen.getByTestId("tts-panel")).toHaveAttribute("data-focused-take-id", "take-1");
    expect(screen.queryByTestId("task-center")).toBeNull();
  });

  it("rejects cross-project task navigation", async () => {
    render(<AIStudioPanel />);
    fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    fireEvent.click(screen.getByRole("button", { name: "定位其他项目任务" }));

    expect(screen.getByTestId("task-center")).toBeInTheDocument();
    expect(jobStoreMocks.loadJob).not.toHaveBeenCalled();
  });
});
