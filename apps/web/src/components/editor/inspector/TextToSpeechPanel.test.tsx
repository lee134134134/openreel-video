import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TextToSpeechPanel } from "./TextToSpeechPanel";
import {
  fetchScriptAudio,
  getOralizeJob,
  getScriptDraft,
  listOralizeJobs,
  saveScriptDraft,
  startOralizeMarkdown,
} from "../../../services/server-ai/tts";
import { useTtsAudioStore } from "../../../stores/tts-store";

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
  startOralizeMarkdown: vi.fn(),
  getOralizeJob: vi.fn(),
  listOralizeJobs: vi.fn(),
  saveScriptDraft: vi.fn(),
  ttsWorkspaceId: () => "workspace-test",
}));

const getScriptDraftMock = vi.mocked(getScriptDraft);
const startOralizeMarkdownMock = vi.mocked(startOralizeMarkdown);
const getOralizeJobMock = vi.mocked(getOralizeJob);
const listOralizeJobsMock = vi.mocked(listOralizeJobs);
const saveScriptDraftMock = vi.mocked(saveScriptDraft);
const fetchScriptAudioMock = vi.mocked(fetchScriptAudio);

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
    useTtsAudioStore.getState().clearAudio();
    ttsJobsState.activeJobs = [];
    ttsJobsState.recentJobs = [];
    getScriptDraftMock.mockResolvedValue({
      script: "",
      docName: "doc.md",
      docSource: "# 测试文档\n这是一段用于生成口播稿的文本。",
    });
    saveScriptDraftMock.mockResolvedValue({ script: "" });
    listOralizeJobsMock.mockResolvedValue([]);
    getOralizeJobMock.mockResolvedValue({ id: "job-1", status: "running" });
  });

  afterEach(() => {
    cleanup();
  });

  it("highlights the selected target length and disables action buttons while generating", async () => {
    const pendingJob = deferred<{ id: string; status: "queued" | "running"; projectId: string }>();
    startOralizeMarkdownMock.mockReturnValue(pendingJob.promise as any);
    // Poll returns running until we flip it.
    let jobDone = false;
    getOralizeJobMock.mockImplementation(async () => {
      if (!jobDone) return { id: "job-oralize-1", status: "running", projectId: "workspace-test" } as any;
      return {
        id: "job-oralize-1",
        status: "done",
        projectId: "workspace-test",
        output: {
          script: "生成好的口播稿内容。",
          chars: 10,
          minChars: 2_200,
          meetsMinimum: false,
          sections: 1,
          expansionPasses: 0,
        },
      } as any;
    });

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
      expect(startOralizeMarkdownMock).toHaveBeenCalledWith(
        expect.objectContaining({
          minChars: 2_200,
          markdown: expect.stringContaining("测试文档"),
          projectId: "workspace-test",
        }),
      ),
    );

    // Start request resolved to a job -> polling begins.
    pendingJob.resolve({ id: "job-oralize-1", status: "queued", projectId: "workspace-test" });

    // Loading state: the generate button turns into a disabled spinner and
    // every preset is locked, so a second click cannot start another job.
    const generating = await screen.findByRole("button", { name: /AI 改写中/ });
    expect(generating).toBeDisabled();
    expect(screen.getByRole("button", { name: "10 分钟" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "3 分钟" })).toBeDisabled();
    expect(screen.getByText(/期间按钮不可重复点击/)).toBeInTheDocument();

    // A duplicate click while the request is in flight must be ignored.
    fireEvent.click(generating);
    expect(startOralizeMarkdownMock).toHaveBeenCalledTimes(1);

    jobDone = true;
    await waitFor(() => expect(screen.getByText("生成好的口播稿内容。")).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.getByRole("button", { name: "AI 生成口播稿（10 分钟）" })).not.toBeDisabled();
  });

  it("resumes an active oralize job after a remount (refresh)", async () => {
    listOralizeJobsMock.mockResolvedValue([
      { id: "job-oralize-running", status: "running", projectId: "workspace-test" } as any,
    ]);
    let polls = 0;
    getOralizeJobMock.mockImplementation(async () => {
      polls += 1;
      if (polls < 2) {
        return { id: "job-oralize-running", status: "running", projectId: "workspace-test" } as any;
      }
      return {
        id: "job-oralize-running",
        status: "done",
        projectId: "workspace-test",
        output: {
          script: "刷新后恢复的口播稿",
          chars: 9,
          minChars: 25000,
          meetsMinimum: false,
          sections: 1,
          expansionPasses: 0,
        },
      } as any;
    });

    render(<TextToSpeechPanel />);

    // Loading state is shown while the running job is polled.
    expect(await screen.findByRole("button", { name: /AI 改写中/ })).toBeDisabled();
    await waitFor(() => expect(screen.getByText("刷新后恢复的口播稿")).toBeInTheDocument(), { timeout: 4000 });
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

  it("restores the saved document, script and audio link after a remount", async () => {
    const createObjectURL = vi.fn(() => "blob:restored");
    const revokeObjectURL = vi.fn();
    const urlApi = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    const originalCreate = urlApi.createObjectURL;
    const originalRevoke = urlApi.revokeObjectURL;
    urlApi.createObjectURL = createObjectURL;
    urlApi.revokeObjectURL = revokeObjectURL;

    try {
      getScriptDraftMock.mockResolvedValue({
        script: "已有口播稿",
        docName: "doc.md",
        docSource: "源文档",
        audio: { uploadId: "up-1", url: "/api/files/uploads/a.mp3", voiceId: "男声1" },
      });
      fetchScriptAudioMock.mockResolvedValue(new Blob(["audio"], { type: "audio/mpeg" }));

      render(<TextToSpeechPanel />);

      await waitFor(() =>
        expect(fetchScriptAudioMock).toHaveBeenCalledWith(expect.objectContaining({ uploadId: "up-1" })),
      );
      await waitFor(() => expect(useTtsAudioStore.getState().generatedAudio).not.toBeNull());
      expect(useTtsAudioStore.getState().uploadId).toBe("up-1");
      expect(screen.getByText("已有口播稿")).toBeInTheDocument();
    } finally {
      urlApi.createObjectURL = originalCreate;
      urlApi.revokeObjectURL = originalRevoke;
    }
  });
});
