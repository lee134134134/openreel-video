import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTtsActions } from "./useTtsActions";

const { audioState, projectState, refillVoiceoverMock, refillSubtitleMock } = vi.hoisted(() => ({
  audioState: {
    generatedAudio: null as Blob | null,
    isAudioSaved: false,
    audioUrl: null as string | null,
    uploadId: null as string | null,
    projectId: null as string | null,
    setGeneratedAudio: vi.fn(),
    markAudioSaved: vi.fn(),
    clearAudio: vi.fn(),
  },
  projectState: {
    project: { id: "project-1" },
    importMedia: vi.fn(),
    forceSave: vi.fn(),
  },
  refillVoiceoverMock: vi.fn(),
  refillSubtitleMock: vi.fn(),
}));

vi.mock("../../../../stores/tts-store", () => ({
  useTtsAudioStore: Object.assign(
    (selector: (state: typeof audioState) => unknown) => selector(audioState),
    { getState: () => audioState },
  ),
}));

vi.mock("../../../../stores/project-store", () => ({
  useProjectStore: Object.assign(
    (selector: (state: typeof projectState) => unknown) => selector(projectState),
    { getState: () => projectState },
  ),
}));

vi.mock("../../../../stores/timeline-store", () => ({
  useTimelineStore: {
    getState: () => ({ playheadPosition: 5 }),
  },
}));

vi.mock("../../../../services/track-refill", () => ({
  refillVoiceoverTrack: refillVoiceoverMock,
  refillSubtitleTrack: refillSubtitleMock,
}));

vi.mock("../../../../services/server-ai/uploads", () => ({
  deleteUpload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../../services/server-ai/tts", () => ({
  saveScriptAudio: vi.fn().mockResolvedValue(undefined),
  clearScriptAudio: vi.fn().mockResolvedValue({ ok: true }),
  ttsWorkspaceId: () => "workspace-1",
}));

describe("useTtsActions auto timeline insertion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    audioState.generatedAudio = null;
    audioState.audioUrl = null;
    audioState.setGeneratedAudio = vi.fn((blob: Blob | null, uploadId?: string | null) => {
      audioState.generatedAudio = blob;
      audioState.uploadId = uploadId ?? null;
    });
    audioState.markAudioSaved = vi.fn(() => { audioState.isAudioSaved = true; });
    audioState.clearAudio = vi.fn(() => { audioState.generatedAudio = null; });
    refillVoiceoverMock.mockResolvedValue({ success: true, mediaId: "m1", clipId: "c1" });
    refillSubtitleMock.mockResolvedValue({ success: true, count: 2 });
    projectState.forceSave = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("inserts generated audio and timestamped subtitles automatically with cue metadata", async () => {
    const setText = vi.fn();
    const setError = vi.fn();
    const onGenerationMeta = vi.fn();
    const cues = [
      { index: 0, text: "第一句。", startTime: 0, endTime: 2 },
      { index: 1, text: "第二句。", startTime: 2, endTime: 5 },
    ];

    const { result } = renderHook(() =>
      useTtsActions({
        selectedVoice: "女声1",
        text: "第一句。第二句。",
        allVoices: [{ voice_id: "女声1", name: "女声1", category: "local", labels: {} }],
        favoriteVoices: [],
        generateWithLocalTts: async () => ({
          blob: new Blob(["mp3"], { type: "audio/mpeg" }),
          uploadId: "upload-1",
          durationSec: 5,
          warnings: ["文本缺少句末标点"],
          cues,
        }),
        setText,
        setError,
        autoAddToTimeline: true,
        onGenerationMeta,
      }),
    );

    await act(async () => {
      await result.current.generateSpeech();
    });

    expect(onGenerationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ durationSec: 5, warnings: ["文本缺少句末标点"], cues }),
    );
    expect(refillVoiceoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ startTime: 5, filename: expect.stringContaining("女声1_") }),
    );
    expect(refillSubtitleMock).toHaveBeenCalledWith([
      { text: "第一句。", startTime: 5, endTime: 7 },
      { text: "第二句。", startTime: 7, endTime: 10 },
    ]);
    expect(projectState.forceSave).toHaveBeenCalled();
    expect(audioState.markAudioSaved).toHaveBeenCalledOnce();
    expect(audioState.clearAudio).not.toHaveBeenCalled();
    expect(result.current.hasUnsavedAudio).toBe(false);
    expect(result.current.successMsg).toContain("2 条时间戳字幕");
    expect(setError.mock.calls.every(([value]) => value === null)).toBe(true);
  });

  it("reports a rejected browser audio playback instead of showing a false playing state", async () => {
    audioState.audioUrl = "blob:generated-audio";
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const setError = vi.fn();
    const { result } = renderHook(() =>
      useTtsActions({
        selectedVoice: "女声1",
        text: "试听音频。",
        allVoices: [],
        favoriteVoices: [],
        setText: vi.fn(),
        setError,
      }),
    );
    const play = vi.fn().mockRejectedValue(new Error("NotSupportedError"));
    result.current.audioRef.current = {
      play,
      pause: vi.fn(),
      load: vi.fn(),
      set src(_value: string) {},
    } as unknown as HTMLAudioElement;

    await act(async () => {
      result.current.togglePlayback();
      await Promise.resolve();
    });

    expect(play).toHaveBeenCalledOnce();
    expect(result.current.isPlaying).toBe(false);
    expect(setError).toHaveBeenCalledWith(expect.stringContaining("NotSupportedError"));
  });
});
