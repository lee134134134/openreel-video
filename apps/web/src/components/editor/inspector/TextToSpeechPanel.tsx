import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProjectStore } from "../../../stores/project-store";
import {
  Mic,
  Loader2,
  Sparkles,
  AlertTriangle,
  FileText,
  Upload,
  Pencil,
  Plus,
  Share2,
} from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftCard as Card } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { ToolcraftTextAreaControl } from "@openreel/ui";
import {
  ToolcraftDialog as Dialog,
  ToolcraftDialogHeader as DialogHeader,
  ToolcraftLayout as Layout,
  ToolcraftLayoutContent as LayoutContent,
  ToolcraftLayoutFooter as LayoutFooter,
} from "@openreel/ui";
import { useSettingsStore } from "../../../stores/settings-store";
import { useSkillsStore } from "../../../stores/skills-store";
import { useIndexTts2Api } from "./hooks/useIndexTts2Api";
import { useTtsJobs } from "./hooks/useTtsJobs";
import { useTtsActions } from "./hooks/useTtsActions";
import { VoiceBrowser } from "./VoiceBrowser";
import { AudioResult } from "./AudioResult";
import { TtsJobsCard } from "./TtsJobsCard";
import {
  checkTtsIntegrity,
  cancelOralizeJob,
  createDigitalHumanVideo,
  getScriptDraft,
  fetchScriptAudio,
  getOralizeJob,
  listOralizeJobs,
  listScriptDraftVersions,
  restoreScriptDraftVersion,
  resumeOralizeJob,
  saveScriptDraft,
  startOralizeMarkdown,
  ttsWorkspaceId,
} from "../../../services/server-ai/tts";
import type { NarrationCue, OralizeResult, ScriptDraftVersion } from "../../../services/server-ai/tts";
import { useTtsAudioStore } from "../../../stores/tts-store";
import { useUIStore } from "../../../stores/ui-store";
import { toast } from "../../../stores/notification-store";
import { MediaReviewPanel } from "../ai-studio/MediaReviewPanel";
import { copyTextToClipboard, formatReviewTimecode } from "../ai-studio/media-review-format";
import type { ElevenLabsVoice } from "./tts-types";
import { ReviewedTtsSegments } from "./ReviewedTtsSegments";
import type { TtsTaskTarget } from "../../../services/server-ai/tasks";

/** Fixed spoken-script target: standard/natural speaking pace, ~4,000
 * characters (about 20 minutes of Chinese speech). There is only one mode. */
const ORAL_TARGET_CHARS = 4_000;

/** Elapsed durations are shown in minutes (e.g. 12 分 30 秒) instead of raw `s`. */
function formatMinutes(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return m > 0 ? `${m} 分 ${String(s).padStart(2, "0")} 秒` : `${s} 秒`;
}

/** Timestamp positions in mm:ss form. */
function formatClock(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

type OralMode = "audio" | "audio-bgm" | "digital";

const ORAL_MODES: ReadonlyArray<{ value: OralMode; label: string }> = [
  { value: "audio", label: "仅音频" },
  { value: "audio-bgm", label: "音频 + BGM" },
  { value: "digital", label: "数字人口播" },
];

const BGM_MOODS: ReadonlyArray<{ value: "calm" | "uplifting" | "cinematic"; label: string }> = [
  { value: "calm", label: "舒缓" },
  { value: "uplifting", label: "轻快" },
  { value: "cinematic", label: "电影感" },
];

/**
 * 文章转语音（统一创作入口 · 纯音频）：
 *   1. MD 文档 -> 口播稿 (LLM rewrite, editable)
 *   2. 口播稿 -> 语音 (local indexTTS2, long-form background job)
 *   3. 人工审核后发布到喜马拉雅
 *
 * 数字人视频统一在「数字人视频」页签（PPT 数字人 / 数字人成片 / 真人出镜），
 * 这里只负责产出口播稿和 MP3/发布音频，避免同一能力多处入口。
 */
export const TextToSpeechPanel: React.FC<{
  newSessionNonce?: number;
  focusedJobId?: string;
  focusedTarget?: TtsTaskTarget;
}> = ({
  newSessionNonce = 0,
  focusedJobId,
  focusedTarget,
}) => {
  const { favoriteVoices } = useSettingsStore();
  const openModal = useUIStore((state) => state.openModal);
  const uploadId = useTtsAudioStore((state) => state.uploadId);
  const [audioTimeSec, setAudioTimeSec] = useState(0);
  const [audioDurationSec, setAudioDurationSec] = useState(0);
  // Durable workspace key: the editor project id changes on every refresh
  // unless a project was saved and reopened, which orphaned every draft.
const hasOpenProject = useProjectStore((state) => state.hasOpenProject);
const activeProjectId = useProjectStore((state) => state.project.id);
const projectId = hasOpenProject ? activeProjectId : ttsWorkspaceId();
  const localTts = useIndexTts2Api();
  const ttsJobs = useTtsJobs();
  const hasLocalTts = localTts.available;
  // A server-owned job survives refresh/unmount; this is what the panel shows
  // after a reload instead of only an in-memory "生成中" spinner.
  const activeTtsJob = ttsJobs.activeJobs[0];
  const visibleTtsJobs = useMemo(() => {
    const visible = [...ttsJobs.activeJobs, ...ttsJobs.recentJobs];
    if (!focusedJobId || visible.some((job) => job.id === focusedJobId)) return visible;
    const focused = ttsJobs.jobs.find((job) => job.id === focusedJobId);
    return focused ? [focused, ...visible] : visible;
  }, [focusedJobId, ttsJobs.activeJobs, ttsJobs.jobs, ttsJobs.recentJobs]);

  const [text, setText] = useState("");
  const [selectedVoice, setSelectedVoice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [docName, setDocName] = useState<string | null>(null);
  const [docSource, setDocSource] = useState("");
  const [isOralizing, setIsOralizing] = useState(false);
  const [oralizeElapsed, setOralizeElapsed] = useState(0);
  const [oralizeStage, setOralizeStage] = useState<string | null>(null);
  const [oralizeProgress, setOralizeProgress] = useState<number | null>(null);
  const [oralizeNote, setOralizeNote] = useState<string | null>(null);
  const [recoverableOralizeJobId, setRecoverableOralizeJobId] = useState<string | null>(null);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [scriptDraft, setScriptDraft] = useState("");
  const [oralMode, setOralMode] = useState<OralMode>("audio");
  const [bgmMood, setBgmMood] = useState<"calm" | "uplifting" | "cinematic">("calm");
  const [emotion, setEmotion] = useState("warm");
  const [creatingDigital, setCreatingDigital] = useState(false);
  const [digitalMsg, setDigitalMsg] = useState<string | null>(null);
  const [textIntegrity, setTextIntegrity] = useState<string[]>([]);
  const [generationWarnings, setGenerationWarnings] = useState<string[]>([]);
  const [lastCues, setLastCues] = useState<NarrationCue[]>([]);
  const [versions, setVersions] = useState<ScriptDraftVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Set as soon as the user changes the script: a late draft fetch must not
  // overwrite what they typed.
  const editedRef = useRef(false);
  // Synchronous guard: state updates are async, so a fast double click could
  // otherwise start two oralize requests before `isOralizing` renders.
  const oralizeInFlightRef = useRef(false);
  const oralizeJobIdRef = useRef<string | null>(null);
  const oralizePollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (focusedJobId) setOralMode("audio");
  }, [focusedJobId]);

  // Resume a running oralize job after refresh/remount.
  useEffect(() => {
    let cancelled = false;
    void listOralizeJobs()
      .then((jobs) => {
        if (cancelled || oralizeJobIdRef.current) return;
        const projectJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => job.projectId === projectId);
        const active = projectJobs.find(
          (job) =>
            (job.status === "queued" || job.status === "running"),
        );
        if (active) {
          pollOralizeJob(active.id, ORAL_TARGET_CHARS);
        } else {
          const interrupted = projectJobs.find((job) => job.status === "cancelled" || job.status === "failed");
          setRecoverableOralizeJobId(interrupted?.id ?? null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      stopOralizePoll();
      oralizeInFlightRef.current = false;
      oralizeJobIdRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // Restore the saved 口播稿 draft for this project after a refresh/remount.
  // The chain is document -> script -> audio; the audio link is durable on the
  // server, so re-fetch its bytes and put them back into the audio store.
  useEffect(() => {
    let cancelled = false;
    editedRef.current = false;
    void getScriptDraft(projectId)
      .then((draft) => {
        if (cancelled) return;
        // Text restore yields to edits the user already started; the audio
        // link belongs to the project and is handled either way.
        if (!editedRef.current) {
          if (draft) {
            setText(draft.script ?? "");
            setDocName(draft.docName ?? null);
            setDocSource(draft.docSource ?? "");
          } else {
            // Project switch: never leave the previous project's script on screen.
            setText("");
            setDocName(null);
            setDocSource("");
          }
        }
        const audio = draft?.audio ?? null;
        if (audio?.voiceId) setSelectedVoice(audio.voiceId);
        if (audio?.url) {
          const held = useTtsAudioStore.getState();
          // Keep fresher in-memory audio from this same project (e.g. a job
          // that finished while the draft request was in flight).
          if (held.projectId === projectId && held.generatedAudio) return;
          void fetchScriptAudio(audio)
            .then((blob) => {
              if (cancelled) return;
              const current = useTtsAudioStore.getState();
              if (current.projectId === projectId && current.generatedAudio) return;
              current.setGeneratedAudio(blob, audio.uploadId, projectId);
            })
            .catch(() => undefined);
        } else if (useTtsAudioStore.getState().projectId !== projectId) {
          // This project has no saved audio: do not show another project's.
          useTtsAudioStore.getState().clearAudio();
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Persist quietly: a save failure is surfaced in the panel's error card but
  // never blocks editing or generation.
  const persistDraft = (fields: { script: string; docName?: string | null; docSource?: string | null }): void => {
    void saveScriptDraft({ projectId, ...fields }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "保存口播稿失败");
    });
  };

  // Oralization runs several LLM calls; show elapsed time so a long wait
  // never looks like a frozen button.
  useEffect(() => {
    if (!isOralizing) {
      setOralizeElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(
      () => setOralizeElapsed(Math.round((Date.now() - startedAt) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [isOralizing]);

  const localVoices = useMemo<ElevenLabsVoice[]>(
    () =>
      localTts.voices.map((voice) => ({
        voice_id: voice.id,
        name: voice.label,
        category: "local",
        labels: {},
        preview_url: voice.previewUrl,
        configured: voice.configured,
        reference: voice.reference,
        referencePath: voice.referencePath,
        emotion: voice.emotion,
        adapterId: voice.adapterId,
      })),
    [localTts.voices],
  );

  useEffect(() => {
    if (localVoices.length === 0) return;
    if (!localVoices.some((voice) => voice.voice_id === selectedVoice)) {
      setSelectedVoice(localVoices[0].voice_id);
    }
  }, [localVoices, selectedVoice]);

  const selectedVoiceInfo = useMemo(
    () => localTts.voices.find((voice) => voice.id === selectedVoice),
    [localTts.voices, selectedVoice],
  );

  // Live text-integrity probe: warns about truncation / dangling endings while
  // editing instead of only discovering it after a long synthesis.
  useEffect(() => {
    const value = text.trim();
    if (!value) {
      setTextIntegrity([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void checkTtsIntegrity(value)
        .then((result) => {
          if (!cancelled) setTextIntegrity(Array.isArray(result?.warnings) ? result.warnings : []);
        })
        .catch(() => undefined);
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text]);

  const loadVersions = (): void => {
    setVersionsLoading(true);
    void listScriptDraftVersions(projectId)
      .then((list) => setVersions(Array.isArray(list) ? list : []))
      .catch(() => setVersions([]))
      .finally(() => setVersionsLoading(false));
  };

  const {
    isGenerating,
    isPlaying,
    generatedAudio,
    hasUnsavedAudio,
    successMsg,
    audioRef,
    getSelectedVoiceName,
    togglePlayback,
    handleAudioEnded,
    saveToMedia,
    addToTimeline,
    downloadAudio,
    deleteGeneratedAudio,
  } = useTtsActions({
    selectedVoice,
    text,
    allVoices: localVoices,
    favoriteVoices,
    // Every synthesis goes through the server-side /tts/jobs queue: the CPU
    // service can take minutes even for a short paragraph, and a synchronous
    // request would lose its progress on refresh or a panel unmount.
    generateWithLocalTts: hasLocalTts
      ? (content, voiceId, signal) =>
          localTts.generateLong(
            content,
            voiceId,
            undefined,
            signal,
            oralMode === "audio-bgm" ? bgmMood : null,
            emotion,
          )
      : undefined,
    setText,
    setError,
    // A generated 25k script is expensive to recreate: keep it after saving.
    clearTextOnSave: false,
    // Long-form jobs run server-side; keep polling after the panel unmounts.
    abortOnUnmount: false,
    // Audio generated from this panel is deliberately kept out of the editor
    // timeline; reviewed segment audio is merged only on explicit request.
    autoAddToTimeline: false,
    onGenerationMeta: (meta) => {
      setGenerationWarnings(Array.isArray(meta.warnings) ? meta.warnings : []);
      setLastCues(Array.isArray(meta.cues) ? meta.cues : []);
    },
  });

  const spokenChars = useMemo(() => text.replace(/\s+/g, "").length, [text]);
  const draftChars = useMemo(() => scriptDraft.replace(/\s+/g, "").length, [scriptDraft]);

  const openScript = (): void => {
    setScriptDraft(text);
    setScriptOpen(true);
    loadVersions();
  };

  /**
   * 新建空白口播稿：先保存当前口播稿（历史版本可恢复），再清空草稿并打开
   * 空白编辑弹窗，方便只粘贴有问题的几段文字重新生成与审核。
   */
  const startNewScript = async (): Promise<void> => {
    if (isOralizing) return;
    if (text.trim() && !window.confirm("新建空白口播稿会清空当前页面；原口播稿会保留在历史版本中，可在「查看 / 编辑」里恢复。继续？")) {
      return;
    }
    try {
      if (text.trim()) {
        await saveScriptDraft({ projectId, script: text, docName, docSource });
      }
      await saveScriptDraft({ projectId, script: "", docName: null, docSource: null });
    } catch (err) {
      setError(err instanceof Error ? err.message : "新建口播稿失败");
      return;
    }
    editedRef.current = true;
    setText("");
    setDocName(null);
    setDocSource("");
    setError(null);
    setOralizeNote("已新建空白口播稿：粘贴有问题的段落并保存，原口播稿可在「历史版本」中恢复。");
    setTextIntegrity([]);
    setGenerationWarnings([]);
    setLastCues([]);
    setRecoverableOralizeJobId(null);
    setDigitalMsg(null);
    useTtsAudioStore.getState().clearAudio();
    setScriptDraft("");
    setScriptOpen(true);
    loadVersions();
  };

  // 统一页签栏的「新增」按钮通过递增 nonce 触发与面板内「新增」相同的全新会话流程。
  const lastNewSessionNonceRef = useRef(newSessionNonce);
  useEffect(() => {
    if (newSessionNonce === lastNewSessionNonceRef.current) return;
    lastNewSessionNonceRef.current = newSessionNonce;
    void startNewScript();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newSessionNonce]);

  const handleRestoreVersion = async (version: ScriptDraftVersion): Promise<void> => {
    try {
      const restored = await restoreScriptDraftVersion(projectId, version.id);
      editedRef.current = true;
      setText(restored.script ?? "");
      setDocName(restored.docName ?? docName);
      setDocSource(restored.docSource ?? docSource);
      setScriptDraft(restored.script ?? "");
      setOralizeNote(`已恢复 ${new Date(version.createdAt).toLocaleString()} 的版本`);
      loadVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复历史版本失败");
    }
  };

  const handleDigitalVideo = async (): Promise<void> => {
    if (!text.trim()) {
      setError("请先准备口播稿");
      return;
    }
    setCreatingDigital(true);
    setError(null);
    setDigitalMsg(null);
    try {
      const job = await createDigitalHumanVideo({
        text: text.trim(),
        voiceId: selectedVoice || undefined,
        aspectRatio: "16:9",
        targetDurationSec: Math.max(15, Math.round(spokenChars / 4.5)),
      });
      setDigitalMsg(`已创建数字人口播任务：${String(job.id).slice(0, 8)}…（可在「数字人视频」/「视频生成」查看进度）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建数字人口播任务失败");
    } finally {
      setCreatingDigital(false);
    }
  };

  const saveScript = (): void => {
    editedRef.current = true;
    setText(scriptDraft);
    setOralizeNote(null);
    setScriptOpen(false);
    persistDraft({ script: scriptDraft, docName, docSource });
  };

  useEffect(() => {
    return () => {
      if (oralizePollRef.current) {
        clearTimeout(oralizePollRef.current);
        oralizePollRef.current = null;
      }
    };
  }, []);

  const stopOralizePoll = (): void => {
    if (oralizePollRef.current) {
      clearTimeout(oralizePollRef.current);
      oralizePollRef.current = null;
    }
  };

  const applyOralizeResult = (result: OralizeResult, targetMinChars: number): void => {
    editedRef.current = true;
    setText(result.script);
    // Server auto-saves the draft on completion (survives refresh).
    if (result.warning) {
      setOralizeNote(result.warning);
    } else if (!result.meetsMinimum) {
      setOralizeNote(`当前 ${result.chars} 字，未达到 ${targetMinChars} 字`);
    }
  };

  const pollOralizeJob = (jobId: string, targetMinChars: number): void => {
    stopOralizePoll();
    oralizeJobIdRef.current = jobId;
    oralizeInFlightRef.current = true;
    setIsOralizing(true);
    setOralizeStage(null);
    setOralizeProgress(null);
    setError(null);

    const tick = async (): Promise<void> => {
      try {
        const job = await getOralizeJob(jobId);
        if (oralizeJobIdRef.current !== jobId) return;
        if (job.status === "done" && job.output) {
          stopOralizePoll();
          oralizeInFlightRef.current = false;
          oralizeJobIdRef.current = null;
          setIsOralizing(false);
          setRecoverableOralizeJobId(null);
          setOralizeStage(null);
          setOralizeProgress(null);
          applyOralizeResult(job.output, job.output.minChars || targetMinChars);
          return;
        }
        if (job.status === "failed" || job.status === "cancelled") {
          stopOralizePoll();
          oralizeInFlightRef.current = false;
          oralizeJobIdRef.current = null;
          setIsOralizing(false);
          setRecoverableOralizeJobId(job.id);
          setOralizeStage(null);
          setOralizeProgress(null);
          setError(job.error || "生成口播稿失败");
          return;
        }
        // queued/running: show the server-side stage and progress.
        if (job.stage) setOralizeStage(job.stage);
        if (typeof job.progress === "number") setOralizeProgress(job.progress);
      } catch {
        // transient network error: keep polling
      }
      if (oralizeJobIdRef.current === jobId) {
        oralizePollRef.current = setTimeout(() => void tick(), 2000);
      }
    };

    void tick();
  };

  const pickDocument = async (file: File | null): Promise<void> => {
    if (!file) return;
    setError(null);
    setOralizeNote(null);
    editedRef.current = true;
    if (file.size > 2_000_000) {
      setError("文档超过 2 MB，请拆分后再上传");
      return;
    }
    try {
      const content = await file.text();
      setDocName(file.name);
      setDocSource(content);
      setText("");
      // Persist the first link of the chain immediately: a refresh right
      // after the upload must not lose the document.
      persistDraft({ script: "", docName: file.name, docSource: content });
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取文档失败");
    }
  };

  const handleOralize = async (): Promise<void> => {
    if (oralizeInFlightRef.current) return;
    if (!docSource.trim()) {
      setError("请先上传 MD/文本 文档");
      return;
    }
    oralizeInFlightRef.current = true;
    setIsOralizing(true);
    setOralizeStage(null);
    setOralizeProgress(null);
    setError(null);
    setOralizeNote(null);
    try {
      const job = await startOralizeMarkdown({
        markdown: docSource,
        minChars: ORAL_TARGET_CHARS,
        skills: useSkillsStore.getState().activeSkillInputs("tts"),
        projectId,
      });
      setRecoverableOralizeJobId(null);
      // Poll in background; survives remount because server owns the job.
      pollOralizeJob(job.id, ORAL_TARGET_CHARS);
    } catch (err) {
      oralizeInFlightRef.current = false;
      setIsOralizing(false);
      setError(err instanceof Error ? err.message : "生成口播稿失败");
    }
  };

  const handleCancelOralize = async (): Promise<void> => {
    const jobId = oralizeJobIdRef.current;
    if (!jobId) return;
    try {
      await cancelOralizeJob(jobId);
      stopOralizePoll();
      oralizeJobIdRef.current = null;
      oralizeInFlightRef.current = false;
      setIsOralizing(false);
      setOralizeStage(null);
      setOralizeProgress(null);
      setRecoverableOralizeJobId(jobId);
      setOralizeNote("任务已中断，已完成的改写会保留；可继续任务。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "中断口播稿任务失败");
      // The server did not confirm cancellation; keep observing the same job.
      if (oralizeJobIdRef.current === jobId) pollOralizeJob(jobId, ORAL_TARGET_CHARS);
    }
  };

  const handleResumeOralize = async (): Promise<void> => {
    if (!recoverableOralizeJobId || oralizeInFlightRef.current) return;
    try {
      const resumed = await resumeOralizeJob(recoverableOralizeJobId);
      setRecoverableOralizeJobId(null);
      pollOralizeJob(resumed.id, ORAL_TARGET_CHARS);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复口播稿任务失败");
    }
  };

  const resolveAudioContext = useCallback((timeSec: number) => {
    if (lastCues.length > 0) {
      const hit = lastCues.find((cue) => timeSec >= cue.startTime && timeSec <= cue.endTime)
        ?? lastCues[lastCues.length - 1];
      if (hit) {
        return { segmentIndex: hit.index, contextText: hit.text.slice(0, 120) };
      }
    }
    const raw = text.trim();
    const total = audioDurationSec;
    if (!raw || !Number.isFinite(total) || total <= 0) return {};
    const sentences = raw
      .split(/(?<=[。！？!?；;…])\s*|\n+/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (!sentences.length) return {};
    const weights = sentences.map((part) => Math.max(1, [...part].length));
    const sum = weights.reduce((acc, value) => acc + value, 0);
    let cursor = 0;
    for (let i = 0; i < sentences.length; i += 1) {
      const share = (weights[i] / sum) * total;
      if (timeSec <= cursor + share || i === sentences.length - 1) {
        return { segmentIndex: i, contextText: sentences[i].slice(0, 120) };
      }
      cursor += share;
    }
    return {};
  }, [lastCues, text, audioDurationSec]);

  return (
    <div className="space-y-3 w-full min-w-0 max-w-full">
      <audio
        ref={audioRef as React.RefObject<HTMLAudioElement>}
        onLoadedMetadata={(event) => {
          if (Number.isFinite(event.currentTarget.duration)) {
            setAudioDurationSec(event.currentTarget.duration);
          }
        }}
        onTimeUpdate={(event) => setAudioTimeSec(event.currentTarget.currentTime || 0)}
        onSeeked={(event) => setAudioTimeSec(event.currentTarget.currentTime || 0)}
        onEnded={() => {
          handleAudioEnded();
          setAudioTimeSec(0);
        }}
        className="hidden"
      />

      <Card
        variant="default"
        padding={2}
        className="flex items-center justify-between border border-primary/30"
      >
        <div className="flex items-center gap-2">
          <Mic size={16} className="text-primary" aria-hidden />
          <div className="flex flex-col gap-0.5 min-w-0">
            <Text type="body" color="primary" weight="bold" display="block" className="text-[11px]">
              文档转口播配音
            </Text>
            <Text type="supporting" color="secondary" display="block" className="text-[9px]">
              MD 文档 → 口播稿 → 语音（本地 indexTTS2）
            </Text>
          </div>
        </div>
        <Button
          label="新增"
          icon={<Plus size={12} aria-hidden />}
          variant="secondary"
          size="sm"
          onClick={() => void startNewScript()}
          isDisabled={isOralizing || creatingDigital}
          className="shrink-0 text-[9px]"
        />
      </Card>

      {!hasLocalTts && (
        <Card variant="yellow" padding={2} className="border border-primary/30">
          <Text type="supporting" className="text-[10px] text-primary">
            本地 indexTTS2 服务不可用。请启动本地配音服务（services/indextts2）后再试。
          </Text>
        </Card>
      )}

      {/* 口播模式：仅音频 / 音频+BGM / 数字人口播（live plan） */}
      <Card variant="default" padding={2} className="space-y-2 border border-border/70">
        <div className="flex items-center justify-between gap-2">
          <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
            口播模式
          </Text>
          <Text type="supporting" color="secondary" className="text-[9px]">
            {oralMode === "audio" ? "仅产出口播音频" : oralMode === "audio-bgm" ? "人声 + 程序化 BGM 混音" : "调用 /videogen/live 生成数字人成片"}
          </Text>
        </div>
        <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="口播模式">
          {ORAL_MODES.map((mode) => {
            const selected = oralMode === mode.value;
            return (
              <Button
                key={mode.value}
                label={mode.label}
                variant={selected ? "primary" : "secondary"}
                size="sm"
                onClick={() => setOralMode(mode.value)}
                isDisabled={isGenerating || isOralizing || creatingDigital}
                aria-pressed={selected}
                className={`text-[9px] ${selected ? "ring-1 ring-primary/50" : ""}`}
              />
            );
          })}
        </div>
        {oralMode === "audio-bgm" && (
          <label className="flex items-center justify-between gap-2">
            <Text type="supporting" color="secondary" className="text-[9px]">BGM 风格</Text>
            <select
              aria-label="BGM 风格"
              value={bgmMood}
              onChange={(event) => setBgmMood(event.target.value as "calm" | "uplifting" | "cinematic")}
              disabled={isGenerating || isOralizing}
              className="rounded border border-border bg-bg-2 px-2 py-1 text-[10px] text-fg"
            >
              {BGM_MOODS.map((mood) => (
                <option key={mood.value} value={mood.value}>{mood.label}</option>
              ))}
            </select>
          </label>
        )}
        {oralMode === "digital" && (
          <Text type="supporting" className="block text-[9px] leading-relaxed text-primary">
            数字人口播会以当前口播稿创建 /videogen/live 任务（参考人像 + 分镜 I2V/TTS）；真实口型同步 lipsync 仍未配置。
          </Text>
        )}
        <label className="flex items-center justify-between gap-2">
          <Text type="supporting" color="secondary" className="text-[9px]">情绪预设</Text>
          <select
            aria-label="情绪预设"
            value={emotion}
            onChange={(event) => setEmotion(event.target.value)}
            disabled={isGenerating || isOralizing}
            className="rounded border border-border bg-bg-2 px-2 py-1 text-[10px] text-fg"
          >
            {["warm", "calm", "gentle", "serious", "friendly"].map((preset) => (
              <option key={preset} value={preset}>{preset}</option>
            ))}
          </select>
        </label>
        <Text type="supporting" color="secondary" className="block text-[9px]">
          分段审核完成后才手动合并；本页不会自动把音频加入配音轨或发布。
        </Text>
        {lastCues.length > 0 && (
          <Text type="supporting" color="secondary" className="block text-[9px]">
            最近一次旁白时间戳字幕：{lastCues.length} 条（{formatClock(lastCues[0]?.startTime ?? 0)} – {formatClock(lastCues[lastCues.length - 1]?.endTime ?? 0)}）
          </Text>
        )}
      </Card>

      {/* Server-owned jobs first: after a refresh this is where the running
          generation and its progress reappear. */}
      <TtsJobsCard
        jobs={visibleTtsJobs}
        focusedJobId={focusedJobId}
        onLoad={ttsJobs.loadResult}
        onRetry={ttsJobs.retry}
        onRetryFromSegment={ttsJobs.retryFromSegment}
        onCancel={ttsJobs.cancel}
      />

      {/* 第一步：MD 文档 -> 口播稿 */}
      <Card variant="default" padding={2} className="space-y-2 border border-border/70">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <FileText size={13} className="shrink-0 text-fg-3" aria-hidden />
            <Text type="supporting" className="truncate text-[10px]">
              {docName ?? "未选择文档（.md / .txt）"}
            </Text>
          </div>
          <Button
            label={docName ? "重新上传" : "上传文档"}
            icon={<Upload size={12} aria-hidden />}
            variant="secondary"
            size="sm"
            onClick={() => fileRef.current?.click()}
            isDisabled={isOralizing}
            className="shrink-0 text-[9px]"
          />
          <input
            ref={fileRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              event.target.value = "";
              void pickDocument(file);
            }}
          />
        </div>
        {docSource && (
          <Text type="supporting" color="secondary" className="text-[9px]">
            源文档 {docSource.length.toLocaleString()} 字 · 将分段改写为口语化口播稿
          </Text>
        )}
        <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5">
          <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
            标准 / 自然语速
          </Text>
          <Text type="supporting" color="secondary" className="text-[9px]">
            目标约 {ORAL_TARGET_CHARS.toLocaleString()} 字（约 20 分钟）
          </Text>
        </div>
        <Button
          label={
            isOralizing
              ? `AI 改写中… ${formatMinutes(oralizeElapsed)}`
              : `AI 生成口播稿（约 ${ORAL_TARGET_CHARS.toLocaleString()} 字）`
          }
          icon={
            isOralizing ? (
              <Loader2 size={13} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={13} aria-hidden />
            )
          }
          variant="primary"
          size="md"
          onClick={() => void handleOralize()}
          isDisabled={isOralizing || !docSource.trim()}
          isLoading={isOralizing}
          aria-busy={isOralizing}
          className="w-full"
        />
        {!docSource.trim() && (
          <Text type="supporting" color="secondary" className="text-[9px]">
            请先上传 .md / .txt 文档，生成按钮才会启用。
          </Text>
        )}
        {isOralizing && (
          <div className="flex items-start gap-2 rounded-md border border-primary/30 bg-primary/5 px-2 py-1.5">
            <Loader2 size={12} className="mt-0.5 shrink-0 animate-spin text-primary" aria-hidden />
            <Text type="supporting" className="text-[9px] leading-relaxed text-fg-2">
              正在生成口播稿（标准语速 · 约 {ORAL_TARGET_CHARS.toLocaleString()} 字）
              {oralizeStage ? ` · ${oralizeStage}` : ""}
              {oralizeProgress !== null ? `（${Math.round(oralizeProgress * 100)}%）` : ""}
              ，已用时 {formatMinutes(oralizeElapsed)}。
              刷新页面会继续同一任务；中断后可从已保存的分段继续。
            </Text>
          </div>
        )}
        {isOralizing && (
          <Button
            label="中断改写（保留进度）"
            variant="secondary"
            size="sm"
            onClick={() => void handleCancelOralize()}
            className="w-full"
          />
        )}
        {!isOralizing && recoverableOralizeJobId && (
          <Button
            label="继续未完成的口播稿改写"
            variant="secondary"
            size="sm"
            onClick={() => void handleResumeOralize()}
            className="w-full"
          />
        )}
      </Card>

      {/* 第二步：口播稿（点击弹窗查看 / 编辑 / 保存） -> 语音 */}
      <Card
        variant="default"
        padding={2}
        className="space-y-1.5 border border-border/70 cursor-pointer transition-colors hover:border-primary/40"
        onClick={openScript}
      >
        <div className="flex items-center justify-between gap-2">
          <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
            口播稿
          </Text>
          <Button
            label="查看 / 编辑"
            icon={<Pencil size={11} aria-hidden />}
            variant="secondary"
            size="sm"
            onClick={(event) => {
              event.stopPropagation();
              openScript();
            }}
            className="shrink-0 text-[9px]"
          />
        </div>
        <div className="max-h-40 overflow-hidden whitespace-pre-wrap rounded-md bg-bg-2/60 p-2 text-[10px] leading-relaxed text-fg-2">
          {text || "（空）上传文档后点击生成，或点击此处粘贴 / 编辑口播稿…"}
        </div>
      </Card>
      <div className="flex items-center justify-between">
        <Text
          type="supporting"
          className={`text-[9px] ${spokenChars >= ORAL_TARGET_CHARS ? "text-status-success" : "text-primary"}`}
        >
          {spokenChars.toLocaleString()} / {ORAL_TARGET_CHARS.toLocaleString()} 字
        </Text>
        <Text type="supporting" color="secondary" className="text-[9px]">
          {spokenChars >= ORAL_TARGET_CHARS ? "已达到目标字数" : "低于目标字数，仍可生成"}
        </Text>
      </div>

      {oralizeNote && (
        <Card variant="yellow" padding={2} className="border border-primary/30">
          <Text type="supporting" className="text-[9px] text-primary">
            {oralizeNote}
          </Text>
        </Card>
      )}

      {(textIntegrity.length > 0 || generationWarnings.length > 0) && (
        <Card
          variant="yellow"
          padding={2}
          role="alert"
          aria-label="文本完整性提示"
          className="border border-primary/30"
        >
          <Text type="supporting" weight="medium" className="block text-[9px] text-primary">
            文本完整性提示（仍可继续，但建议先检查）
          </Text>
          {[...new Set([...textIntegrity, ...generationWarnings])].map((warning) => (
            <Text key={warning} type="supporting" className="block text-[9px] text-primary">
              · {warning}
            </Text>
          ))}
        </Card>
      )}

      {selectedVoiceInfo && selectedVoiceInfo.configured === false && (
        <Card variant="yellow" padding={2} role="status" aria-label="声纹未配置" className="border border-primary/30">
          <Text type="supporting" className="block text-[9px] leading-relaxed text-primary">
            当前音色「{selectedVoiceInfo.label}」未绑定参考音频（将回退默认参考音色）。请把 3–10 秒干净人声放到
            services/indextts2/voices/{selectedVoiceInfo.id}.wav，或配置 INDEXTTS2_VOICE_MAP / INDEXTTS2_REF_AUDIO。
          </Text>
        </Card>
      )}

      <Text type="supporting" color="secondary" className="text-[9px] leading-relaxed">
        所有配音都在服务端后台按句分段合成并缓存重复片段；本机 CPU 约 1 分钟/短句，长文可能需要数小时。
        刷新页面或切换页签后任务仍会继续，进度显示在顶部「后台配音任务」卡片，完成后点「载入结果」。
      </Text>

      <VoiceBrowser
        selectedVoice={selectedVoice}
        onSelectVoice={setSelectedVoice}
        allVoices={localVoices}
        isLoadingVoices={localTts.isLoading}
      />

      {error && (
        <Card
          variant="red"
          padding={2}
          className="flex items-center justify-between gap-2 border border-status-error/30"
        >
          <Text type="supporting" className="text-[10px] text-status-error">
            {error}
          </Text>
        </Card>
      )}

      {successMsg && (
        <Card variant="default" padding={2} className="border border-status-success/30">
          <Text type="supporting" className="text-[10px] text-status-success">
            {successMsg}
          </Text>
        </Card>
      )}

      {digitalMsg && (
        <Card variant="default" padding={2} className="border border-status-success/30">
          <Text type="supporting" className="text-[10px] text-status-success">
            {digitalMsg}
          </Text>
        </Card>
      )}

      {oralMode === "digital" ? (
        <Button
          label={creatingDigital ? "创建数字人口播中…" : "生成数字人口播视频（live plan）"}
          icon={
            creatingDigital ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={14} aria-hidden />
            )
          }
          variant="primary"
          size="md"
          onClick={() => void handleDigitalVideo()}
          isDisabled={creatingDigital || isGenerating || isOralizing || !text.trim()}
          isLoading={creatingDigital}
          className="w-full"
        />
      ) : (
        <ReviewedTtsSegments
          script={text}
          projectId={projectId}
          voiceId={selectedVoice}
          emotion={emotion}
          bgmMood={oralMode === "audio-bgm" ? bgmMood : undefined}
          focusedTarget={focusedTarget}
        />
      )}

      {activeTtsJob && (
        <Card variant="default" padding={2} className="space-y-1 border border-primary/25 bg-primary/5">
          <div className="flex items-center justify-between gap-2 text-[10px]">
            <span className="font-medium text-fg">配音生成进度（可观测）</span>
            <span className="tabular-nums text-primary">
              {activeTtsJob.status === "running" ? `${Math.max(0, Math.min(100, Math.round((activeTtsJob.progress ?? 0) * 100)))}%` : "排队中"}
            </span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-bg-3" role="progressbar" aria-valuenow={Math.round((activeTtsJob.progress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={`h-full rounded-full bg-accent transition-[width] duration-500 ${(activeTtsJob.progress ?? 0) <= 0 ? "w-1/4 animate-pulse" : ""}`}
              style={(activeTtsJob.progress ?? 0) > 0 ? { width: `${Math.max(0, Math.min(100, Math.round((activeTtsJob.progress ?? 0) * 100)))}%` } : undefined}
            />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] tabular-nums text-fg-2">
            <span>已用 <span className="font-medium text-fg">{formatMinutes(activeTtsJob.elapsedSec ?? 0)}</span></span>
            {activeTtsJob.status === "running" && activeTtsJob.etaSec ? <span>预计剩余 <span className="font-medium text-fg">{formatMinutes(activeTtsJob.etaSec)}</span></span> : null}
            {activeTtsJob.chunkDone !== undefined && activeTtsJob.chunkTotal ? <span>分段 <span className="font-medium text-fg">{activeTtsJob.chunkDone}/{activeTtsJob.chunkTotal}</span></span> : null}
          </div>
          <Text type="supporting" color="secondary" className="block text-[9px]">
            可在上方「后台配音任务」卡片中断；中断/刷新/服务重启后已完成分段会保留，可继续生成。
          </Text>
        </Card>
      )}

      {hasUnsavedAudio && (
        <Card
          variant="yellow"
          padding={2}
          className="flex items-center gap-1.5 border border-primary/30"
        >
          <AlertTriangle size={12} className="text-primary shrink-0" aria-hidden />
          <Text type="supporting" className="text-[9px] text-primary">
            Unsaved audio — save to media, add to timeline, or download to keep it.
          </Text>
        </Card>
      )}

      {generatedAudio && (
        <>
          <AudioResult
            generatedAudio={generatedAudio}
            voiceName={getSelectedVoiceName()}
            isPlaying={isPlaying}
            isGenerating={isGenerating}
            onTogglePlayback={togglePlayback}
            onSaveToMedia={saveToMedia}
            onAddToTimeline={addToTimeline}
            onDownload={downloadAudio}
            onDelete={() => void deleteGeneratedAudio()}
          />
          <div className="rounded-md border border-border/70 bg-bg-2 px-2.5 py-2 space-y-1.5" aria-label="音频进度条">
            <div className="flex items-center justify-between text-[10px] tabular-nums text-fg-muted">
              <span>{formatReviewTimecode(audioTimeSec, "audio")}</span>
              <span>{formatReviewTimecode(audioDurationSec, "audio")}</span>
            </div>
            <input
              type="range"
              aria-label="音频审听进度"
              min={0}
              max={audioDurationSec > 0 ? audioDurationSec : 1}
              step={0.1}
              value={audioDurationSec > 0 ? Math.min(audioTimeSec, audioDurationSec) : 0}
              disabled={audioDurationSec <= 0}
              onChange={(event) => {
                const next = Number(event.target.value) || 0;
                if (audioRef.current) audioRef.current.currentTime = next;
                setAudioTimeSec(next);
              }}
              className="h-1.5 w-full cursor-pointer accent-accent"
            />
          </div>
          <MediaReviewPanel
            targetType="audio"
            targetId={`tts-draft:${projectId}`}
            title={docName ? docName.replace(/\.[^.]+$/, "") : "口播音频"}
            metaSummary={`音色 ${getSelectedVoiceName()}${audioDurationSec > 0 ? ` · ${audioDurationSec.toFixed(1)}s` : ""}${uploadId ? ` · ${uploadId.slice(0, 8)}` : ""}`}
            currentTimeSec={audioTimeSec}
            durationSec={audioDurationSec}
            getCurrentTime={() => audioRef.current?.currentTime ?? audioTimeSec}
            seekTo={(sec) => {
              if (audioRef.current) audioRef.current.currentTime = sec;
              setAudioTimeSec(sec);
            }}
            pause={() => audioRef.current?.pause()}
            resolveContext={resolveAudioContext}
            onSendToAi={(exportText) => {
              void copyTextToClipboard(exportText).then((ok) => {
                toast.success(
                  "音频修改清单已准备",
                  ok ? "已复制到剪贴板，粘贴到 AI 对话框即可触发二次修改。" : "请点击「一键复制全部问题」粘贴到对话框。",
                );
              });
            }}
          />
          {uploadId && (
            <Button
              label="人工审核通过 · 发布到喜马拉雅"
              icon={<Share2 size={12} aria-hidden />}
              variant="secondary"
              size="sm"
              onClick={() =>
                openModal("publishCenter", {
                  uploadId,
                  title: docName ? docName.replace(/\.[^.]+$/, "") : "口播音频",
                })
              }
              className="w-full"
            />
          )}
        </>
      )}

      <Text type="supporting" color="secondary" display="block" className="text-[9px] text-center">
        Powered by indexTTS2（本地服务）
      </Text>

      <Dialog
        isOpen={scriptOpen}
        onOpenChange={(open) => {
          if (!open) setScriptOpen(false);
        }}
        width={1040}
      >
        <Layout
          header={
            <DialogHeader
              title="口播稿"
              subtitle={`${draftChars.toLocaleString()} 字 · 目标 ${ORAL_TARGET_CHARS.toLocaleString()} 字`}
              onOpenChange={(open) => {
                if (!open) setScriptOpen(false);
              }}
              startContent={<FileText size={18} className="text-primary" aria-hidden />}
            />
          }
          content={
            <LayoutContent className="flex flex-col p-5">
              <ToolcraftTextAreaControl
                label="口播稿"
                isLabelHidden
                value={scriptDraft}
                onChange={setScriptDraft}
                placeholder="粘贴或编辑口播稿…"
                rows={18}
                width="100%"
                inputClassName="resize-y border-border/80 bg-bg-1/80"
                style={{
                  minHeight: "min(44vh, 420px)",
                  padding: "16px",
                  fontSize: "17px",
                  lineHeight: 1.8,
                  fontWeight: 400,
                }}
              />
              <div className="mt-4 space-y-2" aria-label="口播稿历史版本">
                <div className="flex items-center justify-between">
                  <Text type="supporting" weight="medium" className="text-[10px] text-fg-2">历史版本</Text>
                  <Button label="刷新版本" variant="ghost" size="sm" onClick={loadVersions} isLoading={versionsLoading} className="text-[10px]" />
                </div>
                {versions.length === 0 ? (
                  <Text type="supporting" color="secondary" className="text-[10px]">
                    {versionsLoading ? "正在加载历史版本…" : "暂无历史版本（保存口播稿后自动记录）"}
                  </Text>
                ) : (
                  <div className="max-h-36 space-y-1 overflow-y-auto">
                    {versions.map((version) => (
                      <div key={version.id} className="flex items-center gap-2 rounded border border-border/60 bg-bg-2/50 px-2 py-1.5">
                        <div className="min-w-0 flex-1">
                          <Text type="supporting" className="block truncate text-[10px] text-fg">
                            {version.chars.toLocaleString()} 字 · {new Date(version.createdAt).toLocaleString()}
                          </Text>
                          <Text type="supporting" color="secondary" className="block truncate text-[9px]">
                            {version.preview || "（空）"}
                          </Text>
                        </div>
                        <Button
                          label="恢复此版本"
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleRestoreVersion(version)}
                          className="shrink-0 text-[9px]"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider className="justify-between">
              <Text type="supporting" color="secondary" className="text-[11px]">
                {draftChars.toLocaleString()} / {ORAL_TARGET_CHARS.toLocaleString()} 字
              </Text>
              <div className="flex items-center gap-2">
                <Button label="取消" variant="secondary" size="sm" onClick={() => setScriptOpen(false)} />
                <Button label="保存" variant="primary" size="sm" onClick={saveScript} />
              </div>
            </LayoutFooter>
          }
        />
      </Dialog>
    </div>
  );
};

export default TextToSpeechPanel;
