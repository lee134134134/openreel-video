import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TextToSpeechPanel } from "./TextToSpeechPanel";
import {
  checkTtsIntegrity,
  cancelOralizeJob,
  createReviewedSegmentJob,
  createDigitalHumanVideo,
  fetchScriptAudio,
  getOralizeJob,
  getReviewedSegmentJob,
  getScriptDraft,
  listOralizeJobs,
  listScriptDraftVersions,
  restoreScriptDraftVersion,
  resumeOralizeJob,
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

const { ttsVoiceState } = vi.hoisted(() => ({
  ttsVoiceState: {
    voices: [{
      id: "男声1",
      label: "男声1",
      adapterId: "indextts2",
      configured: true,
      reference: "voice-map",
      referencePath: "/samples/voices/男声1.wav",
    }] as Array<Record<string, unknown>>,
  },
}));

const { ttsActionsState } = vi.hoisted(() => ({
  ttsActionsState: {
    autoAddToTimeline: false,
  },
}));

vi.mock("./hooks/useIndexTts2Api", () => ({
  useIndexTts2Api: () => ({
    available: true,
    voices: ttsVoiceState.voices,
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
    retryFromSegment: vi.fn(),
    cancel: vi.fn(),
  }),
}));

vi.mock("./hooks/useTtsActions", () => ({
  useTtsActions: (options: { autoAddToTimeline?: boolean }) => {
    ttsActionsState.autoAddToTimeline = Boolean(options?.autoAddToTimeline);
    return ({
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
  }); },
}));

vi.mock("../../../services/server-ai/tts", () => ({
  checkTtsIntegrity: vi.fn(),
  createReviewedSegmentJob: vi.fn(),
  cancelOralizeJob: vi.fn(),
  createDigitalHumanVideo: vi.fn(),
  getScriptDraft: vi.fn(),
  fetchScriptAudio: vi.fn(),
  startOralizeMarkdown: vi.fn(),
  getOralizeJob: vi.fn(),
  getReviewedSegmentJob: vi.fn(),
  listOralizeJobs: vi.fn(),
  mergeReviewedSegments: vi.fn(),
  listScriptDraftVersions: vi.fn(),
  restoreScriptDraftVersion: vi.fn(),
  resumeOralizeJob: vi.fn(),
  saveScriptDraft: vi.fn(),
  ttsWorkspaceId: () => "workspace-test",
}));

const getScriptDraftMock = vi.mocked(getScriptDraft);
const startOralizeMarkdownMock = vi.mocked(startOralizeMarkdown);
const getOralizeJobMock = vi.mocked(getOralizeJob);
const listOralizeJobsMock = vi.mocked(listOralizeJobs);
const cancelOralizeJobMock = vi.mocked(cancelOralizeJob);
const resumeOralizeJobMock = vi.mocked(resumeOralizeJob);
const saveScriptDraftMock = vi.mocked(saveScriptDraft);
const fetchScriptAudioMock = vi.mocked(fetchScriptAudio);
const checkTtsIntegrityMock = vi.mocked(checkTtsIntegrity);
const createDigitalHumanVideoMock = vi.mocked(createDigitalHumanVideo);
const createReviewedSegmentJobMock = vi.mocked(createReviewedSegmentJob);
const getReviewedSegmentJobMock = vi.mocked(getReviewedSegmentJob);
const listScriptDraftVersionsMock = vi.mocked(listScriptDraftVersions);
const restoreScriptDraftVersionMock = vi.mocked(restoreScriptDraftVersion);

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
    localStorage.clear();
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
    cancelOralizeJobMock.mockResolvedValue({ id: "job-1", status: "cancelled" });
    resumeOralizeJobMock.mockResolvedValue({ id: "job-1", status: "queued" });
    checkTtsIntegrityMock.mockResolvedValue({ warnings: [], issues: [], chars: 0 });
    createDigitalHumanVideoMock.mockResolvedValue({ id: "job-digital-12345678", state: "running" });
    createReviewedSegmentJobMock.mockImplementation(async () => ({ id: `segment-job-${createReviewedSegmentJobMock.mock.calls.length}` }));
    getReviewedSegmentJobMock.mockImplementation(async (id) => ({
      id,
      status: "done",
      url: `/api/files/uploads/${id}.mp3`,
      durationSec: 2,
    }));
    listScriptDraftVersionsMock.mockResolvedValue([]);
    restoreScriptDraftVersionMock.mockResolvedValue({ script: "" });
    ttsVoiceState.voices = [{
      id: "男声1",
      label: "男声1",
      adapterId: "indextts2",
      configured: true,
      reference: "voice-map",
      referencePath: "/samples/voices/男声1.wav",
    }];
    ttsActionsState.autoAddToTimeline = false;
  });

  afterEach(() => {
    cleanup();
  });

  it("uses a single natural-speed 5,000-char target and disables action buttons while generating", async () => {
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
          minChars: 5_000,
          meetsMinimum: false,
          sections: 1,
          expansionPasses: 0,
        },
      } as any;
    });

    render(<TextToSpeechPanel />);

    // The restored document enables the generate button (fixed 5,000-char target).
    const generateDefault = await screen.findByRole("button", {
      name: "AI 生成口播稿（约 5,000 字）",
    });
    await waitFor(() => expect(generateDefault).not.toBeDisabled());

    // Single standard/natural-speed mode: no duration presets to choose from.
    expect(screen.getByText("标准 / 自然语速")).toBeInTheDocument();
    expect(screen.getByText(/目标约 5,000 字/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "口播稿目标时长" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "10 分钟" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "长文 2.5 万字" })).not.toBeInTheDocument();

    fireEvent.click(generateDefault);

    await waitFor(() =>
      expect(startOralizeMarkdownMock).toHaveBeenCalledWith(
        expect.objectContaining({
          minChars: 5_000,
          markdown: expect.stringContaining("测试文档"),
          projectId: "workspace-test",
        }),
      ),
    );

    // Start request resolved to a job -> polling begins.
    pendingJob.resolve({ id: "job-oralize-1", status: "queued", projectId: "workspace-test" });

    // Loading state: the generate button turns into a disabled spinner, so a
    // second click cannot start another job.
    const generating = await screen.findByRole("button", { name: /AI 改写中/ });
    expect(generating).toBeDisabled();
    expect(screen.getByText(/刷新页面会继续同一任务/)).toBeInTheDocument();

    // A duplicate click while the request is in flight must be ignored.
    fireEvent.click(generating);
    expect(startOralizeMarkdownMock).toHaveBeenCalledTimes(1);

    jobDone = true;
    await waitFor(() => expect(screen.getByText("生成好的口播稿内容。")).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.getByRole("button", { name: "AI 生成口播稿（约 5,000 字）" })).not.toBeDisabled();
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
          minChars: 5_000,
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

  it("offers checkpoint resume for an interrupted job without starting a new rewrite", async () => {
    listOralizeJobsMock.mockResolvedValue([
      { id: "job-interrupted", status: "cancelled", projectId: "workspace-test" } as any,
    ]);
    resumeOralizeJobMock.mockResolvedValue({
      id: "job-interrupted",
      status: "queued",
      projectId: "workspace-test",
    });
    let polls = 0;
    getOralizeJobMock.mockImplementation(async () => {
      polls += 1;
      if (polls === 1) return { id: "job-interrupted", status: "running" } as any;
      return {
        id: "job-interrupted",
        status: "done",
        output: {
          script: "从检查点继续完成的口播稿",
          chars: 14,
          minChars: 5_000,
          meetsMinimum: false,
          sections: 2,
          expansionPasses: 0,
        },
      } as any;
    });

    render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "继续未完成的口播稿改写" }));

    await waitFor(() => expect(resumeOralizeJobMock).toHaveBeenCalledWith("job-interrupted"));
    expect(startOralizeMarkdownMock).not.toHaveBeenCalled();
    await waitFor(
      () => expect(screen.getByText("从检查点继续完成的口播稿")).toBeInTheDocument(),
      { timeout: 4000 },
    );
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
    expect(screen.getAllByText("50%").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("配音进度 50%")).toBeInTheDocument();
    // The reviewed-segment workflow is separate from the legacy background-job
    // card; it must not expose the old automatic whole-script generation action.
    expect(screen.queryByRole("button", { name: "生成中…" })).not.toBeInTheDocument();
  });

  it("shows a warning when the selected voice has no reference audio", async () => {
    ttsVoiceState.voices = [{
      id: "女声X",
      label: "女声X",
      adapterId: "indextts2",
      configured: false,
      reference: "missing",
    }];
    getScriptDraftMock.mockResolvedValue({ script: "已有口播稿", docName: "doc.md", docSource: "源文档" });
    render(<TextToSpeechPanel />);
    const warning = await screen.findByLabelText("声纹未配置");
    expect(warning).toHaveTextContent("女声X");
    expect(warning).toHaveTextContent("services/indextts2/voices/女声X.wav");
  });

  it("switches oral modes without automatically inserting reviewed audio into the timeline", async () => {
    getScriptDraftMock.mockResolvedValue({ script: "这是一段用于数字人口播的口播稿。", docName: "doc.md", docSource: "源文档" });
    render(<TextToSpeechPanel />);
    await screen.findByText("这是一段用于数字人口播的口播稿。");
    expect(ttsActionsState.autoAddToTimeline).toBe(false);
    expect(screen.getByRole("region", { name: "分段试听与审核" })).toBeInTheDocument();
    expect(screen.queryByLabelText("生成后自动入时间线并生成时间戳字幕")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "音频 + BGM" }));
    expect(screen.getByLabelText("BGM 风格")).toBeInTheDocument();
    expect(ttsActionsState.autoAddToTimeline).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "数字人口播" }));
    expect(ttsActionsState.autoAddToTimeline).toBe(false);
    const digitalButton = screen.getByRole("button", { name: "生成数字人口播视频（live plan）" });
    expect(digitalButton).not.toBeDisabled();
    fireEvent.click(digitalButton);
    await waitFor(() =>
      expect(createDigitalHumanVideoMock).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "这是一段用于数字人口播的口播稿。",
          voiceId: "男声1",
          aspectRatio: "16:9",
        }),
      ),
    );
    expect(await screen.findByText(/已创建数字人口播任务/)).toBeInTheDocument();
    expect(screen.getByText(/job-digi/)).toBeInTheDocument();
  });

  it("regenerates only the selected audio segment using its matching narration text", async () => {
    const secondTakeText = "第二段原文不要变化。";
    getScriptDraftMock.mockResolvedValue({
      script: `第一段文字需要准确重说。\n\n${secondTakeText}`,
      docName: "doc.md",
      docSource: "源文档",
    });
    render(<TextToSpeechPanel />);

    const firstGenerateButtons = await screen.findAllByRole("button", { name: "按这段文字生成语音" });
    expect(firstGenerateButtons).toHaveLength(2);
    fireEvent.click(firstGenerateButtons[1]);
    await waitFor(() => expect(createReviewedSegmentJobMock).toHaveBeenCalledTimes(1));
    expect(createReviewedSegmentJobMock).toHaveBeenLastCalledWith(expect.objectContaining({
      text: secondTakeText,
      projectId: "workspace-test",
      forceRegenerate: false,
    }));

    await screen.findByLabelText("试听第 2 段音频（对应上方文字）");
    fireEvent.click(screen.getByRole("button", { name: "按这段文字重新生成语音" }));
    await waitFor(() => expect(createReviewedSegmentJobMock).toHaveBeenCalledTimes(2));
    expect(createReviewedSegmentJobMock).toHaveBeenLastCalledWith(expect.objectContaining({
      text: secondTakeText,
      projectId: "workspace-test",
      forceRegenerate: true,
    }));
    expect(createReviewedSegmentJobMock.mock.calls.every(([input]) => input.text === secondTakeText)).toBe(true);
  });

  it("makes the accepted segment state visibly and accessibly distinct", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "这一段已生成，可以试听后确认。",
      docName: "doc.md",
      docSource: "源文档",
    });
    render(<TextToSpeechPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

    const acceptButton = await screen.findByRole("button", { name: "第 1 段未确认，点击确认" });
    expect(acceptButton).toHaveAttribute("aria-pressed", "false");
    expect(acceptButton).not.toHaveClass("bg-emerald-600");

    fireEvent.click(acceptButton);
    const acceptedButton = screen.getByRole("button", { name: "第 1 段已确认，点击取消确认" });
    expect(acceptedButton).toHaveAttribute("aria-pressed", "true");
    expect(acceptedButton).toHaveClass("bg-emerald-600", "text-white", "ring-2");
    expect(acceptedButton).toHaveTextContent("已确认");
  });

  it("restores accepted segment marks after the panel is remounted", async () => {
    const narration = "这段确认状态应该在刷新后保留。";
    getScriptDraftMock.mockResolvedValue({
      script: narration,
      docName: "doc.md",
      docSource: "源文档",
    });

    const firstRender = render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");
    fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
    expect(screen.getByRole("button", { name: "第 1 段已确认，点击取消确认" })).toHaveAttribute("aria-pressed", "true");

    firstRender.unmount();
    render(<TextToSpeechPanel />);

    const restoredButton = await screen.findByRole("button", { name: "第 1 段已确认，点击取消确认" });
    expect(restoredButton).toHaveAttribute("aria-pressed", "true");
    expect(restoredButton).toHaveTextContent("已确认 · 取消确认");
    expect(screen.getByText(/标记会自动保存在此浏览器，刷新后可恢复/)).toBeInTheDocument();
  });

  it("shows server text-integrity warnings while editing", async () => {
    getScriptDraftMock.mockResolvedValue({ script: "系统会出现卡顿、阻塞等", docName: "doc.md", docSource: "源文档" });
    checkTtsIntegrityMock.mockResolvedValue({
      warnings: ["文本结尾疑似被截断（停在连接词/未完成成分上）"],
      issues: [{ code: "dangling_ending", message: "文本结尾疑似被截断（停在连接词/未完成成分上）" }],
      chars: 12,
    });
    render(<TextToSpeechPanel />);
    const alert = await screen.findByLabelText("文本完整性提示", {}, { timeout: 3000 });
    expect(alert).toHaveTextContent("文本结尾疑似被截断");
    await waitFor(() => expect(checkTtsIntegrityMock).toHaveBeenCalledWith("系统会出现卡顿、阻塞等"));
  });

  it("lists and restores draft versions from the script dialog", async () => {
    getScriptDraftMock.mockResolvedValue({ script: "当前口播稿", docName: "doc.md", docSource: "源文档" });
    listScriptDraftVersionsMock.mockResolvedValue([
      { id: "ver-1", chars: 5, preview: "旧版本内容", docName: "doc.md", createdAt: "2026-12-24T10:00:00.000Z" },
    ]);
    restoreScriptDraftVersionMock.mockResolvedValue({
      script: "旧版本内容",
      docName: "doc.md",
      docSource: "源文档",
    });
    render(<TextToSpeechPanel />);
    await screen.findByText("当前口播稿");
    fireEvent.click(screen.getByRole("button", { name: "查看 / 编辑" }));
    expect(await screen.findByText("旧版本内容")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    await waitFor(() => expect(restoreScriptDraftVersionMock).toHaveBeenCalledWith("workspace-test", "ver-1"));
    expect(await screen.findByText(/已恢复/)).toBeInTheDocument();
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
      expect(screen.getAllByText("已有口播稿").length).toBeGreaterThan(0);
    } finally {
      urlApi.createObjectURL = originalCreate;
      urlApi.revokeObjectURL = originalRevoke;
    }
  });
});
