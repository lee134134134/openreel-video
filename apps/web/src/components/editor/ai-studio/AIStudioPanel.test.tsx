import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AIStudioPanel } from "./AIStudioPanel";

const jobStoreMocks = vi.hoisted(() => ({
  loadJobs: vi.fn(),
  resetJobs: vi.fn(),
  startNewConversation: vi.fn(),
}));

vi.mock("./chat/ChatModeSwitch", () => ({ ChatModeSwitch: () => <div data-testid="chat-mode-switch" /> }));
vi.mock("./ServerUnreachableBanner", () => ({ ServerUnreachableBanner: () => null }));
vi.mock("./ServerChatThread", () => ({ ServerChatThread: () => <div data-testid="video-thread" /> }));
vi.mock("./ServerChatComposer", () => ({ ServerChatComposer: () => <div data-testid="video-composer" /> }));
vi.mock("../inspector/TextToSpeechPanel", () => ({ TextToSpeechPanel: () => <div data-testid="tts-panel" /> }));
vi.mock("./DigitalHumanStudioPanel", () => ({ DigitalHumanStudioPanel: () => <div data-testid="digital-human-panel" /> }));
vi.mock("./ReferenceLibraryPanel", () => ({ ReferenceLibraryPanel: () => <div data-testid="remix-panel" /> }));

vi.mock("../../../stores/notification-store", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("../../../stores/server-chat-store", () => {
  const state = {
    health: { ok: true },
    checkingHealth: false,
    checkHealth: vi.fn(async () => ({ ok: false })),
    startNewChat: vi.fn(),
    sending: false,
    syncProject: vi.fn(),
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

  it("exposes exactly the four creation tabs and defaults to video generation", () => {
    render(<AIStudioPanel />);
    const labels = ["视频生成", "文章转语音", "数字人视频", "爆款复刻"];
    for (const label of labels) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    // The old five-tab split merged into 数字人视频 / 文章转语音.
    expect(screen.queryByRole("button", { name: "参考拆解" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PPT + 口播" })).toBeNull();
    expect(screen.queryByRole("button", { name: "口播配音" })).toBeNull();
    expect(screen.queryByRole("button", { name: "数字人口播" })).toBeNull();
    expect(screen.getByRole("button", { name: "视频生成" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("video-thread")).toBeTruthy();
    expect(screen.getByTestId("video-composer")).toBeTruthy();
  });

  it("switches between article, digital human and remix panels", () => {
    render(<AIStudioPanel />);

    fireEvent.click(screen.getByRole("button", { name: "文章转语音" }));
    expect(screen.getByTestId("tts-panel")).toBeTruthy();
    expect(screen.queryByTestId("video-thread")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "数字人视频" }));
    expect(screen.getByTestId("digital-human-panel")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "爆款复刻" }));
    expect(screen.getByTestId("remix-panel")).toBeTruthy();
  });

  it("starts a fresh generation thread and resets the visible jobs", async () => {
    render(<AIStudioPanel />);

    fireEvent.click(screen.getByRole("button", { name: "新创作" }));

    expect(jobStoreMocks.startNewConversation).toHaveBeenCalledOnce();
  });
});
