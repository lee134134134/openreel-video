import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TextToSpeechPanel } from "./TextToSpeechPanel";
import { getScriptDraft, oralizeMarkdown, saveScriptDraft } from "../../../services/server-ai/tts";

/** Mutable per-test state for the background TTS job list. */
const { ttsJobsState } = vi.hoisted(() => ({
  ttsJobsState: {
    activeJobs: [] as Array<Record<string, unknown>>,
    recentJobs: [] as Array<Record<string, unknown>>,
  },
}));

vi.mock("../../../stores/settings-store", () => ({
  useSettingsStore: () => ({
    favoriteVoices: [],
    addFavoriteVoice: vi.fn(),
    removeFavoriteVoice: vi.fn(),
  }),
}));

vi.mock("../../../stores/skills-store", () => ({
  useSkillsStore: {
    getState: () => ({ activeSkillInputs: () => [] }),
  },
}));

vi.mock("../../../stores/project-store", () => ({
  useProjectStore: (selector: (state: { project: { id: string } }) => unknown) =>
    selector({ project: { id: "project-1" } }),
}));

vi.mock("./hooks/useIndexTts2Api", () => ({
  useIndexTts2Api: () => ({
    available: true,
    voices: [{ id: "男声1", label: "男声1", adapterId: "indextts2" }],
    isLoading: false,
    generate: vi.fn(),
    generateLong: vi.fn(),
  }),
}));

vi.mock("./hooks/useTtsJobs", () => ({
  useTtsJobs: () => ({
    jobs: [...ttsJobsState.activeJobs, ...ttsJobsState.recentJobs],
    activeJobs: ttsJobsState.activeJobs,
    recentJobs: ttsJobsState.recentJobs,
    loading: false,
    error: null,
    loadResult: vi.fn(),
    retry: vi.fn(),
    cancel: vi.fn(),
  }),
}));

vi.mock("./hooks/useTtsActions", () => ({
  useTtsActions: () => ({
    isGenerating: false,
    isPlaying: false,
    generatedAudio: null,
    hasUnsavedAudio: false,
    successMsg: null,
    audioRef: { current: null },
    getSelectedVoiceName: () => "男声1",
    generateSpeech: vi.fn(),
    togglePlayback: vi.fn(),
    handleAudioEnded: vi.fn(),
    saveToMedia: vi.fn(),
    addToTimeline: vi.fn(),
    downloadAudio: vi.fn(),
    deleteGeneratedAudio: vi.fn(),
  }),
}));

vi.mock("../../../services/server-ai/tts", () => ({
  getScriptDraft: vi.fn(),
  fetchScriptAudio: vi.fn(),
  oralizeMarkdown: vi.fn(),
  saveScriptDraft: vi.fn(),
}));

const getScriptDraftMock = vi.mocked(getScriptDraft);
const oralizeMarkdownMock = vi.mocked(oralizeMarkdown);
const saveScriptDraftMock = vi.mocked(saveScriptDraft);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("TextToSpeechPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ttsJobsState.activeJobs = [];
    ttsJobsState.recentJobs = [];
    getScriptDraftMock.mockResolvedValue({
      script: "",
      docName: "doc.md",
      docSource: "# 测试文档\n这是一段用于生成口播稿的文本。",
    });
    saveScriptDraftMock.mockResolvedValue({ script: "" });
  });

  afterEach(() => {
    cleanup();
  });

  it("highlights the selected target length and disables action buttons while generating", async () => {
    const pending = deferred<{
      script: string;
      chars: number;
      minChars: number;
      meetsMinimum: boolean;
      sections: number;
      expansionPasses: number;
    }>();
    oralizeMarkdownMock.mockReturnValue(pending.promise);

    render(<TextToSpeechPanel />);

    // The restored document enables the generate button.
    const generateDefault = await screen.findByRole("button", {
      name: "AI 生成口播稿（长文 2.5 万字）",
    });
    await waitFor(() => expect(generateDefault).not.toBeDisabled());

    const tenMinutes = screen.getByRole("button", { name: "10 分钟" });
    expect(tenMinutes).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tenMinutes);

    expect(tenMinutes).toHaveAttribute("aria-pressed", "true");
    const generateTen = screen.getByRole("button", { name: "AI 生成口播稿（10 分钟）" });
    expect(generateTen).not.toBeDisabled();

    fireEvent.click(generateTen);

    await waitFor(() =>
      expect(oralizeMarkdownMock).toHaveBeenCalledWith(
        expect.objectContaining({ minChars: 2_200, markdown: expect.stringContaining("测试文档") }),
      ),
    );

    // Loading state: the generate button turns into a disabled spinner and
    // every preset is locked, so a second click cannot start another job.
    const generating = await screen.findByRole("button", { name: /AI 改写中/ });
    expect(generating).toBeDisabled();
    expect(screen.getByRole("button", { name: "10 分钟" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "3 分钟" })).toBeDisabled();
    expect(screen.getByText(/期间按钮不可重复点击/)).toBeInTheDocument();

    // A duplicate click while the request is in flight must be ignored.
    fireEvent.click(generating);
    expect(oralizeMarkdownMock).toHaveBeenCalledTimes(1);

    pending.resolve({
      script: "生成好的口播稿内容。",
      chars: 10,
      minChars: 2_200,
      meetsMinimum: false,
      sections: 1,
      expansionPasses: 0,
    });

    await waitFor(() => expect(screen.getByText("生成好的口播稿内容。")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "AI 生成口播稿（10 分钟）" })).not.toBeDisabled();
  });

  it("shows a running background job after a remount and locks duplicate generation", async () => {
    ttsJobsState.activeJobs = [
      {
        id: "job-refresh",
        status: "running",
        chars: 1_177,
        progress: 0.5,
        chunkDone: 1,
        chunkTotal: 2,
        elapsedSec: 120,
        etaSec: 120,
        retryable: false,
        cancellable: true,
        attempts: 1,
        createdAt: Date.now() - 120_000,
        updatedAt: Date.now(),
      },
    ];

    render(<TextToSpeechPanel />);

    // The server-owned job is rendered at the top of the panel, so a refresh
    // (which remounts this component) still shows the live progress.
    expect(await screen.findByText("后台配音任务")).toBeInTheDocument();
    expect(screen.getByText(/配音进行中/)).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();
    expect(screen.getByLabelText("配音进度 50%")).toBeInTheDocument();
    // Starting a second job while one is running is blocked.
    expect(screen.getByRole("button", { name: "生成中…" })).toBeDisabled();
  });
});
