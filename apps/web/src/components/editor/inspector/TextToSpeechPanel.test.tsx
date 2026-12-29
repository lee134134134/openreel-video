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
  mapReviewedSegmentsToTimeline,
  restoreScriptDraftVersion,
  reviewReviewedSegmentJob,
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

/** Mutable per-test project store state (timeline clips for voiceover replacement). */
const { projectStoreState } = vi.hoisted(() => ({
  projectStoreState: {
    project: {
      id: "project-1",
      timeline: { tracks: [] as unknown[] },
      mediaLibrary: { items: [] as unknown[] },
      aiStudio: { version: 1 as const, tts: undefined as unknown },
    },
    hasOpenProject: false,
    replaceMediaAsset: vi.fn(),
    importMedia: vi.fn(),
    addTrack: vi.fn(),
    addClip: vi.fn(),
    trimClip: vi.fn(),
    updateClipMetadata: vi.fn(),
    updateProjectTtsState: vi.fn(),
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

vi.mock("../../../stores/project-store", () => {
  const useProjectStore = (selector: (s: typeof projectStoreState) => unknown) => selector(projectStoreState);
  useProjectStore.getState = () => projectStoreState;
  return { useProjectStore };
});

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
  reviewReviewedSegmentJob: vi.fn(),
  cancelOralizeJob: vi.fn(),
  createDigitalHumanVideo: vi.fn(),
  getScriptDraft: vi.fn(),
  fetchScriptAudio: vi.fn(),
  startOralizeMarkdown: vi.fn(),
  getOralizeJob: vi.fn(),
  getReviewedSegmentJob: vi.fn(),
  listOralizeJobs: vi.fn(),
  mapReviewedSegmentsToTimeline: vi.fn(),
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
const reviewReviewedSegmentJobMock = vi.mocked(reviewReviewedSegmentJob);
const listScriptDraftVersionsMock = vi.mocked(listScriptDraftVersions);
const mapReviewedSegmentsToTimelineMock = vi.mocked(mapReviewedSegmentsToTimeline);
const restoreScriptDraftVersionMock = vi.mocked(restoreScriptDraftVersion);

const reviewedJobMetadata = new Map<
  string,
  { segmentId?: string; sourceRevision?: string; takeId?: string }
>();
const reviewedJobReviews = new Map<string, "pending" | "accepted" | "rejected">();
let reviewedJobSequence = 0;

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
    projectStoreState.hasOpenProject = false;
    reviewedJobMetadata.clear();
    reviewedJobReviews.clear();
    reviewedJobSequence = 0;
    useTtsAudioStore.getState().clearAudio();
    ttsJobsState.activeJobs = [];
    ttsJobsState.recentJobs = [];
    projectStoreState.project.timeline.tracks = [];
    projectStoreState.project.mediaLibrary.items = [];
    projectStoreState.project.aiStudio = { version: 1, tts: undefined };
    projectStoreState.replaceMediaAsset.mockReset();
    projectStoreState.replaceMediaAsset.mockResolvedValue({ success: true });
    projectStoreState.importMedia.mockReset();
    projectStoreState.addTrack.mockReset();
    projectStoreState.addClip.mockReset();
    projectStoreState.trimClip.mockReset();
    projectStoreState.trimClip.mockResolvedValue({ success: true });
    projectStoreState.updateProjectTtsState.mockReset();
    projectStoreState.updateProjectTtsState.mockImplementation(
      (projectId: string, updater: (current: unknown) => unknown) => {
        if (!projectStoreState.hasOpenProject || projectStoreState.project.id !== projectId) return false;
        projectStoreState.project.aiStudio = {
          ...projectStoreState.project.aiStudio,
          version: 1,
          tts: updater(projectStoreState.project.aiStudio.tts),
        };
        return true;
      },
    );
    projectStoreState.updateClipMetadata.mockReset();
    projectStoreState.updateClipMetadata.mockImplementation(
      (clipId: string, patch: Record<string, unknown>) => {
        const tracks = projectStoreState.project.timeline.tracks as Array<{
          clips: Array<{ id: string; metadata?: Record<string, unknown> }>;
        }>;
        for (const track of tracks) {
          const clip = track.clips.find((item) => item.id === clipId);
          if (clip) {
            clip.metadata = { ...(clip.metadata ?? {}), ...patch };
            return true;
          }
        }
        return false;
      },
    );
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
    createReviewedSegmentJobMock.mockImplementation(async (input) => {
      const id = `segment-job-${++reviewedJobSequence}`;
      reviewedJobMetadata.set(id, {
        segmentId: input.segmentId,
        sourceRevision: input.sourceRevision,
        takeId: input.takeId,
      });
      return { id };
    });
    getReviewedSegmentJobMock.mockImplementation(async (id) => ({
      id,
      status: "done",
      reviewStatus: reviewedJobReviews.get(id) ?? "pending",
      url: `/api/files/uploads/${id}.mp3`,
      uploadId: `upload-${id}`,
      durationSec: 2,
      ...reviewedJobMetadata.get(id),
    }));
    reviewReviewedSegmentJobMock.mockImplementation(async (input) => {
      reviewedJobReviews.set(input.id, input.reviewStatus);
      return {
        id: input.id,
        status: "done",
        reviewStatus: input.reviewStatus,
        uploadId: `upload-${input.id}`,
        url: `/api/files/uploads/${input.id}.mp3`,
        durationSec: 2,
        reviewedAt: 123,
        ...reviewedJobMetadata.get(input.id),
      };
    });
    listScriptDraftVersionsMock.mockResolvedValue([]);
    mapReviewedSegmentsToTimelineMock.mockReset();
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

  it("uses a single natural-speed 4,000-char target and disables action buttons while generating", async () => {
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
          minChars: 4_000,
          meetsMinimum: false,
          sections: 1,
          expansionPasses: 0,
        },
      } as any;
    });

    render(<TextToSpeechPanel />);

    // The restored document enables the generate button (fixed 4,000-char target).
    const generateDefault = await screen.findByRole("button", {
      name: "AI 生成口播稿（约 4,000 字）",
    });
    await waitFor(() => expect(generateDefault).not.toBeDisabled());

    // Single standard/natural-speed mode: no duration presets to choose from.
    expect(screen.getByText("标准 / 自然语速")).toBeInTheDocument();
    expect(screen.getByText(/目标约 4,000 字/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "口播稿目标时长" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "10 分钟" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "长文 2.5 万字" })).not.toBeInTheDocument();

    fireEvent.click(generateDefault);

    await waitFor(() =>
      expect(startOralizeMarkdownMock).toHaveBeenCalledWith(
        expect.objectContaining({
          minChars: 4_000,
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
    expect(screen.getByRole("button", { name: "AI 生成口播稿（约 4,000 字）" })).not.toBeDisabled();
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
          minChars: 4_000,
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
          minChars: 4_000,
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

  it("returns to the reviewed audio mode when Task Center focuses a TTS job", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "第一段文字。\n\n第二段文字。",
      docName: "doc.md",
      docSource: "源文档",
    });
    const view = render(<TextToSpeechPanel />);
    await screen.findByText("第一段文字。");
    fireEvent.click(screen.getByRole("button", { name: "数字人口播" }));
    expect(screen.queryByRole("region", { name: "分段试听与审核" })).not.toBeInTheDocument();

    view.rerender(<TextToSpeechPanel focusedJobId="tts-job-1" />);

    expect(await screen.findByRole("region", { name: "分段试听与审核" })).toBeInTheDocument();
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
    const firstArticle = screen.getByLabelText("第 2 段口播文本").closest("article");
    const segmentId = firstArticle?.getAttribute("data-segment-id");
    const sourceRevision = firstArticle?.getAttribute("data-source-revision");
    expect(createReviewedSegmentJobMock).toHaveBeenLastCalledWith(expect.objectContaining({
      text: secondTakeText,
      projectId: "workspace-test",
      segmentId,
      sourceRevision,
      takeId: expect.any(String),
      // First reviewed-segment take must also be fresh (no shared cache reuse).
      forceRegenerate: true,
    }));

    const player = await screen.findByLabelText("试听第 2 段音频（对应上方文字）");
    const previousTakeUrl = player.getAttribute("src");
    const previousTakeId = firstArticle?.getAttribute("data-take-id");
    expect(previousTakeUrl).toContain("segment-job-1.mp3");
    fireEvent.click(screen.getByRole("button", { name: "按这段文字重新生成语音" }));
    await waitFor(() => expect(createReviewedSegmentJobMock).toHaveBeenCalledTimes(2));
    expect(createReviewedSegmentJobMock).toHaveBeenLastCalledWith(expect.objectContaining({
      text: secondTakeText,
      projectId: "workspace-test",
      segmentId,
      sourceRevision,
      takeId: expect.any(String),
      forceRegenerate: true,
    }));
    const nextTakeId = createReviewedSegmentJobMock.mock.calls[1]?.[0].takeId;
    expect(nextTakeId).toBeTruthy();
    expect(nextTakeId).not.toBe(previousTakeId);
    await waitFor(() =>
      expect(getReviewedSegmentJobMock).toHaveBeenCalledWith("segment-job-2"),
    );
    await waitFor(() => {
      expect(
        screen.getByLabelText("第 2 段口播文本").closest("article")?.getAttribute("data-take-id"),
      ).toBe(nextTakeId);
      expect(
        screen.getByLabelText("试听第 2 段音频（对应上方文字）").getAttribute("src"),
      ).toContain("segment-job-2.mp3");
    });
    expect(
      screen.getByLabelText("试听第 2 段音频（对应上方文字）").getAttribute("src"),
    ).not.toBe(previousTakeUrl);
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
    const card = acceptButton.closest("article");
    expect(card).toHaveAttribute("data-review-state", "pending");
    expect(card).toHaveClass("bg-amber-500/10");

    fireEvent.click(acceptButton);
    await waitFor(() => expect(reviewReviewedSegmentJobMock).toHaveBeenCalledWith({
      id: "segment-job-1",
      projectId: "workspace-test",
      reviewStatus: "accepted",
    }));
    const acceptedButton = screen.getByRole("button", { name: "第 1 段已确认，点击取消确认" });
    expect(acceptedButton).toHaveAttribute("aria-pressed", "true");
    expect(acceptedButton).toHaveClass("bg-emerald-600", "text-white", "ring-2");
    expect(acceptedButton).toHaveTextContent("已确认");
    expect(acceptButton.closest("article")).toHaveAttribute("data-review-state", "accepted");
    expect(acceptButton.closest("article")).toHaveClass("bg-emerald-500/10");
  });

  it("persists rejected segment reviews and restores them from the job", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "这一段需要重新生成。",
      docName: "doc.md",
      docSource: "源文档",
    });
    const firstRender = render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

    fireEvent.click(screen.getByRole("button", { name: "第 1 段标记有问题" }));
    await waitFor(() => expect(reviewReviewedSegmentJobMock).toHaveBeenCalledWith({
      id: "segment-job-1",
      projectId: "workspace-test",
      reviewStatus: "rejected",
    }));
    expect(screen.getByLabelText("第 1 段已标记有问题，点击取消标记")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("第 1 段口播文本").closest("article")).toHaveAttribute("data-review-state", "rejected");

    firstRender.unmount();
    render(<TextToSpeechPanel />);
    expect(await screen.findByLabelText("第 1 段已标记有问题，点击取消标记")).toHaveAttribute("aria-pressed", "true");
  });

  it("does not relabel an older timeline take when a fresh take is accepted", async () => {
    const narration = "新 take 不能冒充旧配音线音频。";
    getScriptDraftMock.mockResolvedValue({
      script: narration,
      docName: "doc.md",
      docSource: "源文档",
    });

    const firstRender = render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");
    const originalArticle = screen.getByLabelText("第 1 段口播文本").closest("article");
    const oldTakeId = originalArticle?.getAttribute("data-take-id");
    const oldSegmentId = originalArticle?.getAttribute("data-segment-id");
    const oldSourceRevision = originalArticle?.getAttribute("data-source-revision");
    expect(oldTakeId).toBeTruthy();

    projectStoreState.project.timeline.tracks = [{
      id: "voice-track-1",
      type: "audio",
      role: "dialogue",
      name: "配音",
      locked: false,
      clips: [{
        id: "old-take-clip",
        mediaId: "old-take-media",
        trackId: "voice-track-1",
        startTime: 0,
        duration: 2,
        metadata: {
          ttsAccepted: false,
          ttsReviewStatus: "pending",
          ttsSegmentId: oldSegmentId,
          ttsSourceRevision: oldSourceRevision,
          ttsTakeId: oldTakeId,
          ttsJobId: "segment-job-1",
        },
      }],
    }];
    firstRender.unmount();
    render(<TextToSpeechPanel />);

    const regenerate = await screen.findByRole("button", { name: "按这段文字重新生成语音" });
    fireEvent.click(regenerate);
    await waitFor(() => expect(createReviewedSegmentJobMock).toHaveBeenCalledTimes(2));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");
    fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
    await waitFor(() => expect(reviewReviewedSegmentJobMock).toHaveBeenCalledWith({
      id: "segment-job-2",
      projectId: "workspace-test",
      reviewStatus: "accepted",
    }));

    const oldClip = (projectStoreState.project.timeline.tracks[0] as {
      clips: Array<{ id: string; metadata?: Record<string, unknown> }>;
    }).clips[0];
    expect(oldClip.id).toBe("old-take-clip");
    expect(oldClip.metadata).toMatchObject({
      ttsAccepted: false,
      ttsReviewStatus: "pending",
      ttsTakeId: oldTakeId,
      ttsJobId: "segment-job-1",
    });
  });

  it("keeps local review state unchanged when the server review request fails", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "审核请求失败时不能假装成功。",
      docName: "doc.md",
      docSource: "源文档",
    });
    reviewReviewedSegmentJobMock.mockRejectedValueOnce(new Error("review endpoint unavailable"));
    render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

    fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
    expect(await screen.findByText("review endpoint unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 1 段未确认，点击确认" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("第 1 段口播文本").closest("article")).toHaveAttribute("data-review-state", "pending");
  });

  it("uses the active editor project ID for reviewed TTS jobs", async () => {
    const narration = "当前项目中的口播分段。";
    projectStoreState.hasOpenProject = true;
    getScriptDraftMock.mockResolvedValue({
      script: narration,
      docName: "project.md",
      docSource: "项目文档",
    });

    render(<TextToSpeechPanel />);

    await screen.findByText(narration);
    await waitFor(() => expect(getScriptDraftMock).toHaveBeenCalledWith("project-1"));
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));

    await waitFor(() =>
      expect(createReviewedSegmentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "project-1",
          text: narration,
        }),
      ),
    );
  });

  it("persists current and accepted take pointers only in the matching editor project", async () => {
    const narration = "项目 ledger 保存当前版本和已接受版本。";
    projectStoreState.hasOpenProject = true;
    getScriptDraftMock.mockResolvedValue({
      script: narration,
      docName: "project.md",
      docSource: "项目文档",
    });

    render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

    const firstState = projectStoreState.project.aiStudio.tts as {
      segments: Array<{ currentTakeId?: string; acceptedTakeId?: string }>;
      takes: Array<{ takeId: string; reviewStatus: string; uploadId?: string }>;
      assets: Array<{ takeId: string; uploadId?: string }>;
    };
    const firstTakeId = firstState.segments[0]?.currentTakeId;
    expect(firstTakeId).toBeTruthy();
    expect(firstState.segments[0]?.acceptedTakeId).toBeUndefined();
    expect(firstState.takes).toContainEqual(expect.objectContaining({
      takeId: firstTakeId,
      reviewStatus: "pending",
      uploadId: `upload-segment-job-1`,
    }));

    fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
    await waitFor(() => {
      const state = projectStoreState.project.aiStudio.tts as typeof firstState;
      expect(state.segments[0]?.acceptedTakeId).toBe(firstTakeId);
      expect(state.takes).toContainEqual(expect.objectContaining({
        takeId: firstTakeId,
        reviewStatus: "accepted",
        uploadId: "upload-segment-job-1",
      }));
      expect(state.assets).toContainEqual(expect.objectContaining({
        takeId: firstTakeId,
        uploadId: "upload-segment-job-1",
      }));
    });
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
    const originalArticle = screen.getByLabelText("第 1 段口播文本").closest("article");
    const originalSegmentId = originalArticle?.getAttribute("data-segment-id");
    const originalSourceRevision = originalArticle?.getAttribute("data-source-revision");
    const originalTakeId = originalArticle?.getAttribute("data-take-id");
    fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "第 1 段已确认，点击取消确认" })).toHaveAttribute("aria-pressed", "true"),
    );

    firstRender.unmount();
    render(<TextToSpeechPanel />);

    const restoredButton = await screen.findByRole("button", { name: "第 1 段已确认，点击取消确认" });
    expect(restoredButton).toHaveAttribute("aria-pressed", "true");
    expect(restoredButton).toHaveTextContent("已确认 · 取消确认");
    const restoredArticle = screen.getByLabelText("第 1 段口播文本").closest("article");
    expect(restoredArticle).toHaveAttribute("data-segment-id", originalSegmentId);
    expect(restoredArticle).toHaveAttribute("data-source-revision", originalSourceRevision);
    expect(restoredArticle).toHaveAttribute("data-take-id", originalTakeId);
    expect(screen.getByText(/在服务端保存确认\/问题标记；刷新后从当前项目任务恢复/)).toBeInTheDocument();
  });

  it("adds stable segment identities when restoring a legacy review session", async () => {
    const narration = "兼容升级前已保存的分段。";
    getScriptDraftMock.mockResolvedValue({
      script: narration,
      docName: "doc.md",
      docSource: "源文档",
    });

    const firstRender = render(<TextToSpeechPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

    const storageKey = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!).find((key) => {
      try {
        return JSON.parse(localStorage.getItem(key) ?? "null")?.script === narration;
      } catch {
        return false;
      }
    });
    expect(storageKey).toBeTruthy();
    const legacy = JSON.parse(localStorage.getItem(storageKey!) ?? "null");
    delete legacy.segments[0].segmentId;
    delete legacy.segments[0].sourceRevision;
    delete legacy.segments[0].takeId;
    localStorage.setItem(storageKey!, JSON.stringify(legacy));
    firstRender.unmount();

    render(<TextToSpeechPanel />);
    await screen.findByLabelText("试听第 1 段音频（对应上方文字）");
    const restoredArticle = screen.getByLabelText("第 1 段口播文本").closest("article");
    const segmentId = restoredArticle?.getAttribute("data-segment-id");
    const sourceRevision = restoredArticle?.getAttribute("data-source-revision");
    expect(segmentId).toBeTruthy();
    expect(sourceRevision).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(storageKey!) ?? "null").segments[0]).toMatchObject({
      segmentId,
      sourceRevision,
    });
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

  it("creates a clean script page from 新增 so only repaired paragraphs need regenerating", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "完整原口播稿内容。",
      docName: "doc.md",
      docSource: "源文档",
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<TextToSpeechPanel />);
      await screen.findByText("完整原口播稿内容。");

      fireEvent.click(screen.getByRole("button", { name: "新增" }));

      await waitFor(() =>
        expect(saveScriptDraftMock).toHaveBeenLastCalledWith({
          projectId: "workspace-test",
          script: "",
          docName: null,
          docSource: null,
        }),
      );
      // The previous script was saved (snapshotted) before clearing.
      expect(saveScriptDraftMock).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "workspace-test", script: "完整原口播稿内容。" }),
      );
      expect(await screen.findByText(/已新建空白口播稿/)).toBeInTheDocument();
      expect(screen.getByPlaceholderText("粘贴或编辑口播稿…")).toHaveValue("");
      expect(listScriptDraftVersionsMock).toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it("replaces audio at the user-specified 配音线 clip position", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "第一段有问题的文字。",
      docName: "doc.md",
      docSource: "源文档",
    });
    projectStoreState.project.timeline.tracks = [
      {
        id: "voice-track-1",
        type: "audio",
        role: "dialogue",
        name: "配音",
        locked: false,
        clips: [
          {
            id: "clip-1",
            mediaId: "media-1",
            trackId: "voice-track-1",
            startTime: 0,
            duration: 2.5,
          },
        ],
      },
    ];
    type TestMedia = { id: string; name: string; type: string; metadata?: { duration?: number } };
    const mediaItems = projectStoreState.project.mediaLibrary.items as TestMedia[];
    mediaItems.push({ id: "media-1", name: "第 5 段配音.mp3", type: "audio", metadata: { duration: 2.5 } });
    projectStoreState.replaceMediaAsset.mockImplementation(async (mediaId: string, file: File) => {
      const item = mediaItems.find((entry) => entry.id === mediaId);
      if (item) {
        item.name = file.name;
        item.metadata = { duration: 3.4 };
      }
      return { success: true };
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, blob: async () => new Blob(["audio"], { type: "audio/mpeg" }) } as Response);
    try {
      render(<TextToSpeechPanel />);
      const generate = await screen.findByRole("button", { name: "按这段文字生成语音" });
      fireEvent.click(generate);
      await screen.findByLabelText("试听第 1 段音频（对应上方文字）");

      const targetSelect = screen.getByLabelText("第 1 段替换目标（配音线片段）");
      expect(targetSelect).toHaveTextContent("配音线第 1 段 · 0:00 · 2.5s · 第 5 段配音.mp3");
      expect(targetSelect).toBeDisabled();
      expect(screen.getByRole("button", { name: "替换到所选位置" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
      await waitFor(() => expect(reviewReviewedSegmentJobMock).toHaveBeenCalledWith({
        id: "segment-job-1",
        projectId: "workspace-test",
        reviewStatus: "accepted",
      }));
      await waitFor(() => expect(targetSelect).not.toBeDisabled());
      fireEvent.change(targetSelect, { target: { value: "clip-1" } });
      fireEvent.click(screen.getByRole("button", { name: "替换到所选位置" }));

      await waitFor(() =>
        expect(projectStoreState.replaceMediaAsset).toHaveBeenCalledWith(
          "media-1",
          expect.any(File),
        ),
      );
      // Replacing keeps the original voiceover clip file name/numbering.
      const replacedFile = projectStoreState.replaceMediaAsset.mock.calls[0][1] as File;
      expect(replacedFile.name).toBe("第 5 段配音.mp3");
      // Clip duration follows the replacement audio so longer takes are not truncated.
      await waitFor(() => expect(projectStoreState.trimClip).toHaveBeenCalledWith("clip-1", 0, 3.4));
      expect(await screen.findByRole("button", { name: "替换该段（配音线位置不变）" })).toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("inserts all generated segments onto the voiceover track when clicking 全部插入配音线", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "第一段文字。\n\n第二段文字。",
      docName: "doc.md",
      docSource: "源文档",
    });
    type TestTrack = {
      id: string;
      type: string;
      role?: string;
      name?: string;
      locked?: boolean;
      clips: Array<{ id: string; mediaId: string; trackId: string; startTime: number; duration: number; metadata?: Record<string, unknown> }>;
    };
    const tracks = projectStoreState.project.timeline.tracks as TestTrack[];
    const mediaItems = projectStoreState.project.mediaLibrary.items as Array<{ id: string; name: string; type: string }>;
    let mediaSeq = 0;
    projectStoreState.addTrack.mockImplementation(async (type: string, _position?: number, options?: { role?: string; name?: string }) => {
      tracks.push({
        id: "voice-track-new",
        type,
        role: options?.role,
        name: options?.name,
        locked: false,
        clips: [],
      });
      return { success: true };
    });
    projectStoreState.importMedia.mockImplementation(async (file: File) => {
      const id = `imported-media-${++mediaSeq}`;
      mediaItems.push({ id, name: file.name, type: "audio" });
      return { success: true };
    });
    projectStoreState.addClip.mockImplementation(async (trackId: string, mediaId: string, startTime: number, metadata?: Record<string, unknown>) => {
      const track = tracks.find((item) => item.id === trackId);
      if (!track) return { success: false, error: { message: "track missing" } };
      track.clips.push({ id: `clip-${mediaId}`, mediaId, trackId, startTime, duration: 2, metadata });
      return { success: true };
    });
    mapReviewedSegmentsToTimelineMock.mockResolvedValue({
      segments: [
        { jobId: "segment-job-1", url: "/api/files/uploads/1.mp3", uploadId: "up-1", durationSec: 2, filename: "1.mp3" },
        { jobId: "segment-job-2", url: "/api/files/uploads/2.mp3", uploadId: "up-2", durationSec: 3, filename: "2.mp3" },
      ],
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, blob: async () => new Blob(["audio"], { type: "audio/mpeg" }) } as Response);
    try {
      render(<TextToSpeechPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "开始分段生成语音" }));
      await waitFor(() => expect(createReviewedSegmentJobMock).toHaveBeenCalledTimes(2));

      const placeAll = await screen.findByRole("button", { name: "全部插入配音线（只插音频）" });
      await waitFor(() => expect(placeAll).not.toBeDisabled());
      fireEvent.click(placeAll);

      await waitFor(() => expect(projectStoreState.addClip).toHaveBeenCalledTimes(2));
      expect(mapReviewedSegmentsToTimelineMock).toHaveBeenCalledWith({
        projectId: "workspace-test",
        jobIds: ["segment-job-1", "segment-job-2"],
      });
      expect(projectStoreState.addClip).toHaveBeenNthCalledWith(
        1,
        "voice-track-new",
        "imported-media-1",
        0,
        expect.objectContaining({
          ttsAccepted: false,
          ttsSegmentId: expect.any(String),
          ttsSourceRevision: expect.any(String),
          ttsTakeId: expect.any(String),
          ttsJobId: "segment-job-1",
        }),
      );
      expect(projectStoreState.addClip).toHaveBeenNthCalledWith(
        2,
        "voice-track-new",
        "imported-media-2",
        2,
        expect.objectContaining({
          ttsAccepted: false,
          ttsSegmentId: expect.any(String),
          ttsSourceRevision: expect.any(String),
          ttsTakeId: expect.any(String),
          ttsJobId: "segment-job-2",
        }),
      );
      expect(tracks[0].clips).toHaveLength(2);
      expect(await screen.findByRole("button", { name: "重新插入未放置的段到配音线" })).toBeInTheDocument();
      // Accepting a segment updates the timeline clip metadata so its color changes.
      fireEvent.click(screen.getByRole("button", { name: "第 1 段未确认，点击确认" }));
      await waitFor(() =>
        expect(projectStoreState.updateClipMetadata).toHaveBeenCalledWith(
          "clip-imported-media-1",
          expect.objectContaining({
            ttsAccepted: true,
            ttsSegmentId: expect.any(String),
            ttsSourceRevision: expect.any(String),
            ttsTakeId: expect.any(String),
            ttsJobId: "segment-job-1",
          }),
        ),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("inserts available segments even when one server job record is missing", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "第一段文字。\n\n第二段文字。",
      docName: "doc.md",
      docSource: "源文档",
    });
    type TestTrack = {
      id: string;
      type: string;
      role?: string;
      name?: string;
      locked?: boolean;
      clips: Array<{ id: string; mediaId: string; trackId: string; startTime: number; duration: number; metadata?: Record<string, unknown> }>;
    };
    const tracks = projectStoreState.project.timeline.tracks as TestTrack[];
    tracks.push({
      id: "voice-track-1",
      type: "audio",
      role: "dialogue",
      name: "配音",
      locked: false,
      clips: [],
    });
    const mediaItems = projectStoreState.project.mediaLibrary.items as Array<{ id: string; name: string; type: string }>;
    let mediaSeq = 0;
    projectStoreState.importMedia.mockImplementation(async (file: File) => {
      const id = `imported-media-${++mediaSeq}`;
      mediaItems.push({ id, name: file.name, type: "audio" });
      return { success: true };
    });
    projectStoreState.addClip.mockImplementation(async (trackId: string, mediaId: string, startTime: number, metadata?: Record<string, unknown>) => {
      const track = tracks.find((item) => item.id === trackId);
      if (!track) return { success: false, error: { message: "track missing" } };
      track.clips.push({ id: `clip-${mediaId}`, mediaId, trackId, startTime, duration: 2, metadata });
      return { success: true };
    });
    // The server lost segment-job-2's job record, but the segment still has its own audio URL.
    mapReviewedSegmentsToTimelineMock.mockResolvedValue({
      segments: [
        { jobId: "segment-job-1", url: "/api/files/uploads/1.mp3", uploadId: "up-1", durationSec: 2, filename: "1.mp3" },
      ],
      skipped: [{ jobId: "segment-job-2", reason: "分段配音任务不存在或尚未完成" }],
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, blob: async () => new Blob(["audio"], { type: "audio/mpeg" }) } as Response);
    try {
      render(<TextToSpeechPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "开始分段生成语音" }));
      await screen.findByLabelText("试听第 2 段音频（对应上方文字）");

      const placeAll = await screen.findByRole("button", { name: "全部插入配音线（只插音频）" });
      await waitFor(() => expect(placeAll).not.toBeDisabled());
      fireEvent.click(placeAll);

      await waitFor(() => expect(projectStoreState.addClip).toHaveBeenCalledTimes(2));
      expect(projectStoreState.addClip).toHaveBeenNthCalledWith(
        1,
        "voice-track-1",
        "imported-media-1",
        0,
        expect.objectContaining({
          ttsAccepted: false,
          ttsSegmentId: expect.any(String),
          ttsSourceRevision: expect.any(String),
          ttsTakeId: expect.any(String),
          ttsJobId: "segment-job-1",
        }),
      );
      expect(projectStoreState.addClip).toHaveBeenNthCalledWith(
        2,
        "voice-track-1",
        "imported-media-2",
        2,
        expect.objectContaining({
          ttsAccepted: false,
          ttsSegmentId: expect.any(String),
          ttsSourceRevision: expect.any(String),
          ttsTakeId: expect.any(String),
          ttsJobId: "segment-job-2",
        }),
      );
      expect(tracks[0].clips).toHaveLength(2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("starts a clean review session from 新增 without inheriting old placed mappings", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "旧会话里有问题的段落。",
      docName: "doc.md",
      docSource: "源文档",
    });
    type TestTrack = {
      id: string;
      type: string;
      role?: string;
      name?: string;
      locked?: boolean;
      clips: Array<{ id: string; mediaId: string; trackId: string; startTime: number; duration: number; metadata?: Record<string, unknown> }>;
    };
    const tracks = projectStoreState.project.timeline.tracks as TestTrack[];
    tracks.push({
      id: "voice-track-1",
      type: "audio",
      role: "dialogue",
      name: "配音",
      locked: false,
      clips: [],
    });
    const mediaItems = projectStoreState.project.mediaLibrary.items as Array<{ id: string; name: string; type: string }>;
    projectStoreState.importMedia.mockImplementation(async (file: File) => {
      const id = `imported-media-${mediaItems.length + 1}`;
      mediaItems.push({ id, name: file.name, type: "audio" });
      return { success: true };
    });
    projectStoreState.addClip.mockImplementation(async (trackId: string, mediaId: string, startTime: number, metadata?: Record<string, unknown>) => {
      const track = tracks.find((item) => item.id === trackId);
      if (!track) return { success: false, error: { message: "track missing" } };
      track.clips.push({ id: `clip-${mediaId}`, mediaId, trackId, startTime, duration: 2, metadata });
      return { success: true };
    });
    mapReviewedSegmentsToTimelineMock.mockResolvedValue({
      segments: [
        { jobId: "segment-job-1", url: "/api/files/uploads/1.mp3", uploadId: "up-1", durationSec: 2, filename: "1.mp3" },
      ],
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, blob: async () => new Blob(["audio"], { type: "audio/mpeg" }) } as Response);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<TextToSpeechPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "按这段文字生成语音" }));
      await screen.findByLabelText("试听第 1 段音频（对应上方文字）");
      fireEvent.click(await screen.findByRole("button", { name: "全部插入配音线（只插音频）" }));
      await screen.findByRole("button", { name: "重新插入未放置的段到配音线" });

      fireEvent.click(screen.getByRole("button", { name: "新增" }));
      const editor = await screen.findByPlaceholderText("粘贴或编辑口播稿…");
      fireEvent.change(editor, { target: { value: "只重做有问题的一段。" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));

      expect(await screen.findByRole("button", { name: "开始分段生成语音" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "重新插入未放置的段到配音线" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "替换该段（配音线位置不变）" })).not.toBeInTheDocument();
      expect(tracks[0].clips).toHaveLength(1);
    } finally {
      confirmSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it("starts a clean page when the shared tab 新增 nonce changes", async () => {
    getScriptDraftMock.mockResolvedValue({
      script: "原标题稿内容。",
      docName: "doc.md",
      docSource: "源文档",
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { rerender } = render(<TextToSpeechPanel newSessionNonce={0} />);
      expect(await screen.findByText("原标题稿内容。")).toBeInTheDocument();

      rerender(<TextToSpeechPanel newSessionNonce={1} />);

      await waitFor(() =>
        expect(saveScriptDraftMock).toHaveBeenLastCalledWith({
          projectId: "workspace-test",
          script: "",
          docName: null,
          docSource: null,
        }),
      );
      expect(confirmSpy).toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });
});
