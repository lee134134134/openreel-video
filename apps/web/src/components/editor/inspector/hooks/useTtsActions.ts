import { useState, useCallback, useRef, useEffect } from "react";
import { useProjectStore } from "../../../../stores/project-store";
import { useTtsAudioStore } from "../../../../stores/tts-store";
import { useTimelineStore } from "../../../../stores/timeline-store";
import { refillSubtitleTrack, refillVoiceoverTrack } from "../../../../services/track-refill";
import { deleteUpload } from "../../../../services/server-ai/uploads";
import { clearScriptAudio, saveScriptAudio, ttsWorkspaceId } from "../../../../services/server-ai/tts";
import type { NarrationCue } from "../../../../services/server-ai/tts";
import type { ElevenLabsVoice, TtsAudioFile } from "../tts-types";

interface UseTtsActionsOptions {
  selectedVoice: string;
  text: string;
  enhanceText?: boolean;
  enhancedPreview?: string | null;
  allVoices: ElevenLabsVoice[];
  favoriteVoices: Array<{ voiceId: string; name: string; previewUrl?: string }>;
  generateWithElevenLabs?: (text: string, voiceId: string, signal?: AbortSignal) => Promise<Blob>;
  /** Preferred local indexTTS2 synthesis; falls back to ElevenLabs when absent. */
  generateWithLocalTts?: (text: string, voiceId: string, signal?: AbortSignal) => Promise<Blob | TtsAudioFile>;
  enhanceViaLlm?: (text: string, signal?: AbortSignal) => Promise<string>;
  setText: (text: string) => void;
  setError: (error: string | null) => void;
  setEnhancedPreview?: (preview: string | null) => void;
  /** Keep the source text after saving/adding to the timeline (long scripts). */
  clearTextOnSave?: boolean;
  /** Let a background job keep polling after the panel unmounts. */
  abortOnUnmount?: boolean;
  /** Automatically insert generated audio on the voiceover track (+ timestamped subtitles). */
  autoAddToTimeline?: boolean;
  /** Metadata returned by synthesis (integrity warnings, narration cues, duration). */
  onGenerationMeta?: (meta: { warnings?: string[]; cues?: NarrationCue[]; durationSec?: number }) => void;
}

/** Match the file extension to the audio the server actually returned. */
function audioFileMeta(blob: Blob): { ext: string; mime: string } {
  if (/mpeg|mp3/i.test(blob.type || "")) return { ext: "mp3", mime: "audio/mpeg" };
  return { ext: "wav", mime: "audio/wav" };
}

interface UseTtsActionsReturn {
  isGenerating: boolean;
  isPlaying: boolean;
  isEnhancing: boolean;
  generatedAudio: Blob | null;
  hasUnsavedAudio: boolean;
  successMsg: string | null;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  getSelectedVoiceName: () => string;
  handleEnhance: () => Promise<void>;
  generateSpeech: () => Promise<void>;
  togglePlayback: () => void;
  handleAudioEnded: () => void;
  saveToMedia: () => Promise<void>;
  addToTimeline: () => Promise<void>;
  downloadAudio: () => Promise<void>;
  /** Discard the draft audio, removing its server DB row/file when present. */
  deleteGeneratedAudio: () => Promise<void>;
  setGeneratedAudio: (blob: Blob | null, uploadId?: string | null) => void;
}

export function useTtsActions(options: UseTtsActionsOptions): UseTtsActionsReturn {
  const {
    selectedVoice,
    text,
    enhanceText = false,
    enhancedPreview = null,
    allVoices,
    favoriteVoices,
    generateWithElevenLabs,
    generateWithLocalTts,
    enhanceViaLlm,
    setText,
    setError,
    setEnhancedPreview,
    clearTextOnSave = true,
    abortOnUnmount = true,
    autoAddToTimeline = false,
    onGenerationMeta,
  } = options;

  const importMedia = useProjectStore((state) => state.importMedia);
  const forceSave = useProjectStore((state) => state.forceSave);
  const project = useProjectStore((state) => state.project);

  // Audio state lives in Zustand store so it survives tab switches
  const generatedAudio = useTtsAudioStore((s) => s.generatedAudio);
  const isAudioSaved = useTtsAudioStore((s) => s.isAudioSaved);
  const audioUrl = useTtsAudioStore((s) => s.audioUrl);
  const storeSetAudio = useTtsAudioStore((s) => s.setGeneratedAudio);
  const storeMarkSaved = useTtsAudioStore((s) => s.markAudioSaved);
  const storeClearAudio = useTtsAudioStore((s) => s.clearAudio);

  const [isGenerating, setIsGenerating] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const generateAbortRef = useRef<AbortController | null>(null);

  const hasUnsavedAudio = generatedAudio !== null && !isAudioSaved;

  // Warn on browser tab close when unsaved audio exists
  useEffect(() => {
    if (!hasUnsavedAudio) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedAudio]);

  // Restore audio src when component remounts with existing audio
  useEffect(() => {
    if (audioRef.current && audioUrl) {
      audioRef.current.src = audioUrl;
      audioRef.current.load();
    }
  }, [audioUrl]);

  // Pause audio and abort in-flight requests on unmount. Long background
  // jobs opt out so their result still lands in the Zustand audio store.
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      if (abortOnUnmount && generateAbortRef.current) {
        generateAbortRef.current.abort();
      }
    };
  }, [abortOnUnmount]);

  const setGeneratedAudio = useCallback((blob: Blob | null, uploadId?: string | null) => {
    if (blob) {
      storeSetAudio(blob, uploadId, ttsWorkspaceId());
    } else {
      storeClearAudio();
    }
  }, [storeSetAudio, storeClearAudio]);

  /** Persist the audio link so a refresh restores it (best effort). */
  const persistAudioLink = useCallback((uploadId?: string | null) => {
    if (!uploadId) return;
    void saveScriptAudio({ projectId: ttsWorkspaceId(), uploadId }).catch((err: unknown) => {
      console.warn("[TTS] 保存配音映射失败:", err);
    });
  }, []);

  /** Drop the persisted audio link (deleted or promoted into project media). */
  const dropAudioLink = useCallback(() => {
    void clearScriptAudio(ttsWorkspaceId()).catch((err: unknown) => {
      console.warn("[TTS] 清除配音映射失败:", err);
    });
  }, []);

  const getSelectedVoiceName = useCallback((): string => {
    const fav = favoriteVoices.find((v) => v.voiceId === selectedVoice);
    if (fav) return fav.name;
    const apiVoice = allVoices.find((v) => v.voice_id === selectedVoice);
    if (apiVoice) return apiVoice.name;
    return "TTS";
  }, [selectedVoice, favoriteVoices, allVoices]);

  const handleEnhance = useCallback(async () => {
    if (!enhanceViaLlm) {
      setError("当前未启用文本增强");
      return;
    }
    if (!text.trim()) {
      setError("请输入一些文本");
      return;
    }

    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;

    setIsEnhancing(true);
    setError(null);

    try {
      const result = await enhanceViaLlm(text.trim(), controller.signal);
      setEnhancedPreview?.(result);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "增强文本失败");
    } finally {
      setIsEnhancing(false);
    }
  }, [text, enhanceViaLlm, setError, setEnhancedPreview]);

  const generateSpeech = useCallback(async () => {
    if (!text.trim() && !enhancedPreview) {
      setError("请输入一些文本");
      return;
    }

    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;

    // Local indexTTS2 is the project standard; ElevenLabs only fills in when
    // the local service is unavailable.
    const synthesize = generateWithLocalTts ?? generateWithElevenLabs;
    if (!synthesize) {
      setError("本地语音服务不可用");
      return;
    }

    setIsGenerating(true);
    setError(null);

    try {
      const finalText = (enhanceText && enhancedPreview) ? enhancedPreview : text.trim();
      const result = await synthesize(finalText, selectedVoice, controller.signal);
      const { blob, uploadId, durationSec, warnings, cues } = result instanceof Blob
        ? { blob: result, uploadId: undefined, durationSec: undefined, warnings: undefined, cues: undefined }
        : result;
      onGenerationMeta?.({ warnings, cues, durationSec });

      storeSetAudio(blob, uploadId, project?.id ?? null);
      // The server also links finished long jobs by itself; this covers other
      // synthesis paths and jobs created before the project id was sent.
      persistAudioLink(uploadId);

      if (autoAddToTimeline) {
        const startAt = useTimelineStore.getState().playheadPosition ?? 0;
        const refill = await refillVoiceoverTrack({
          blob,
          filename: `${getSelectedVoiceName()}_${Date.now()}.${audioFileMeta(blob).ext}`,
          startTime: startAt,
        });
        if (!refill.success) throw new Error(refill.error || "添加到时间轴失败");
        const cueList = cues ?? [];
        if (cueList.length) {
          await refillSubtitleTrack(
            cueList.map((cue) => ({
              text: cue.text,
              startTime: startAt + cue.startTime,
              endTime: startAt + cue.endTime,
            })),
          );
        }
        await forceSave();
        // Keep the generated blob alive for immediate review/playback and mark
        // it saved because the audio is now persisted on the project timeline.
        storeMarkSaved();
        dropAudioLink();
        if (clearTextOnSave) setText("");
        setSuccessMsg(
          cueList.length
            ? `已自动入配音轨并生成 ${cueList.length} 条时间戳字幕`
            : "已自动回填到配音轨",
        );
        return;
      }

      if (audioRef.current) {
        const url = useTtsAudioStore.getState().audioUrl;
        if (url) audioRef.current.src = url;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "生成语音失败");
    } finally {
      setIsGenerating(false);
    }
  }, [
    text,
    enhancedPreview,
    enhanceText,
    selectedVoice,
    generateWithElevenLabs,
    generateWithLocalTts,
    setError,
    storeSetAudio,
    storeMarkSaved,
    project?.id,
    persistAudioLink,
    autoAddToTimeline,
    onGenerationMeta,
    getSelectedVoiceName,
    forceSave,
    dropAudioLink,
    setText,
    clearTextOnSave,
  ]);

  const togglePlayback = useCallback(() => {
    if (!audioRef.current || !audioUrl) return;

    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      setError(null);
      void audioRef.current.play().then(() => {
        setIsPlaying(true);
      }).catch((err: unknown) => {
        setIsPlaying(false);
        setError(err instanceof Error ? `音频播放失败：${err.message}` : "音频播放失败，请重新生成或下载音频检查文件。");
      });
    }
  }, [isPlaying, audioUrl, setError]);

  const handleAudioEnded = useCallback(() => {
    setIsPlaying(false);
  }, []);

  const importToMediaAssets = useCallback(async (): Promise<string | null> => {
    if (!generatedAudio || !project) return null;

    const voiceName = getSelectedVoiceName();
    const timestamp = Date.now();
    const { ext, mime } = audioFileMeta(generatedAudio);
    const fileName = `${voiceName}_${timestamp}.${ext}`;

    const file = new File([generatedAudio], fileName, { type: mime });
    const importResult = await importMedia(file);

    if (!importResult.success || !importResult.actionId) {
      const errorMsg =
        typeof importResult.error === "string"
          ? importResult.error
          : "导入音频失败";
      throw new Error(errorMsg);
    }

    return importResult.actionId;
  }, [generatedAudio, project, getSelectedVoiceName, importMedia]);

  const saveToMedia = useCallback(async () => {
    if (!generatedAudio || !project) return;

    setIsGenerating(true);
    setError(null);
    setSuccessMsg(null);

    try {
      await importToMediaAssets();
      // Flush the project now instead of waiting for the autosave interval.
      await forceSave();
      storeClearAudio();
      dropAudioLink();
      if (clearTextOnSave) setText("");
      setSuccessMsg("已保存到项目媒体库");
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存到媒体失败");
    } finally {
      setIsGenerating(false);
    }
  }, [generatedAudio, project, importToMediaAssets, forceSave, setError, storeClearAudio, dropAudioLink, setText, clearTextOnSave]);

  const addToTimeline = useCallback(async () => {
    if (!generatedAudio || !project) return;

    setIsGenerating(true);
    setError(null);

    try {
      const result = await refillVoiceoverTrack({
        blob: generatedAudio,
        filename: `${getSelectedVoiceName()}_${Date.now()}.${audioFileMeta(generatedAudio).ext}`,
      });
      if (!result.success) {
        throw new Error(result.error || "添加到时间轴失败");
      }
      await forceSave();
      storeClearAudio();
      dropAudioLink();
      if (clearTextOnSave) setText("");
      setSuccessMsg("已回填到配音轨");
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加到时间轴失败");
    } finally {
      setIsGenerating(false);
    }
  }, [generatedAudio, project, getSelectedVoiceName, forceSave, setText, setError, storeClearAudio, dropAudioLink, clearTextOnSave]);

  const deleteGeneratedAudio = useCallback(async (): Promise<void> => {
    const uploadId = useTtsAudioStore.getState().uploadId;
    storeClearAudio();
    dropAudioLink();
    if (!uploadId) return;
    try {
      await deleteUpload(uploadId);
    } catch (err) {
      console.warn("[TTS] Failed to delete the server draft:", err);
    }
  }, [storeClearAudio, dropAudioLink]);

  const downloadAudio = useCallback(async (): Promise<void> => {
    if (!generatedAudio) return;
    storeMarkSaved();

    const voiceName = getSelectedVoiceName();
    const timestamp = Date.now();
    const { ext, mime } = audioFileMeta(generatedAudio);
    const fileName = `${voiceName}_${timestamp}.${ext}`;

    // Prefer the system "Save As" dialog so the user can pick the folder.
    // Falls back to a plain download when the picker is unavailable or declined.
    type SavePicker = (opts: unknown) => Promise<FileSystemFileHandle>;
    const picker = (window as unknown as { showSaveFilePicker?: SavePicker })
      .showSaveFilePicker;
    if (picker) {
      try {
        const handle = await picker({
          suggestedName: fileName,
          types: [{ description: "音频文件", accept: { [mime]: [`.${ext}`] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(generatedAudio);
        await writable.close();
        return;
      } catch (err) {
        // User cancelled the dialog: stop silently, no fallback download.
        if (err instanceof DOMException && err.name === "AbortError") return;
        console.warn("[TTS] Save-file picker failed; falling back to download", err);
      }
    }

    const url = URL.createObjectURL(generatedAudio);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }, [generatedAudio, getSelectedVoiceName, storeMarkSaved]);

  return {
    isGenerating,
    isPlaying,
    isEnhancing,
    generatedAudio,
    hasUnsavedAudio,
    successMsg,
    audioRef,
    getSelectedVoiceName,
    handleEnhance,
    generateSpeech,
    togglePlayback,
    handleAudioEnded,
    saveToMedia,
    addToTimeline,
    downloadAudio,
    deleteGeneratedAudio,
    setGeneratedAudio,
  };
}
