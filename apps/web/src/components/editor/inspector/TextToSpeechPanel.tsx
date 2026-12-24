import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Mic,
  Loader2,
  Volume2,
  Sparkles,
  AlertTriangle,
  FileText,
  Upload,
  Pencil,
  Check,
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
  getScriptDraft,
  fetchScriptAudio,
  getOralizeJob,
  listOralizeJobs,
  saveScriptDraft,
  startOralizeMarkdown,
  ttsWorkspaceId,
} from "../../../services/server-ai/tts";
import type { OralizeResult } from "../../../services/server-ai/tts";
import { useTtsAudioStore } from "../../../stores/tts-store";
import { useUIStore } from "../../../stores/ui-store";
import type { ElevenLabsVoice } from "./tts-types";

/** Target spoken length for an oral script generated from a document. */
const MIN_ORAL_CHARS = 25_000;

/**
 * Target-length presets for the oral script. The value is the minimum spoken
 * character count the server aims for (Chinese speech ≈ 220 chars/minute).
 */
const ORAL_TARGET_PRESETS = [
  { id: "60s", label: "短视频 60s", minChars: 220 },
  { id: "3min", label: "3 分钟", minChars: 700 },
  { id: "10min", label: "10 分钟", minChars: 2_200 },
  { id: "long", label: "长文 2.5 万字", minChars: MIN_ORAL_CHARS },
] as const;

type OralTargetPreset = (typeof ORAL_TARGET_PRESETS)[number];

/**
 * 文章转语音（统一创作入口 · 纯音频）：
 *   1. MD 文档 -> 口播稿 (LLM rewrite, editable)
 *   2. 口播稿 -> 语音 (local indexTTS2, long-form background job)
 *   3. 人工审核后发布到喜马拉雅
 *
 * 数字人视频统一在「数字人视频」页签（PPT 数字人 / 数字人成片 / 真人出镜），
 * 这里只负责产出口播稿和 MP3/发布音频，避免同一能力多处入口。
 */
export const TextToSpeechPanel: React.FC = () => {
  const { favoriteVoices } = useSettingsStore();
  const openModal = useUIStore((state) => state.openModal);
  const uploadId = useTtsAudioStore((state) => state.uploadId);
  // Durable workspace key: the editor project id changes on every refresh
  // unless a project was saved and reopened, which orphaned every draft.
  const projectId = ttsWorkspaceId();
  const localTts = useIndexTts2Api();
  const ttsJobs = useTtsJobs();
  const hasLocalTts = localTts.available;
  // A server-owned job survives refresh/unmount; this is what the panel shows
  // after a reload instead of only an in-memory "生成中" spinner.
  const activeTtsJob = ttsJobs.activeJobs[0];

  const [text, setText] = useState("");
  const [selectedVoice, setSelectedVoice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [docName, setDocName] = useState<string | null>(null);
  const [docSource, setDocSource] = useState("");
  const [isOralizing, setIsOralizing] = useState(false);
  const [oralizeElapsed, setOralizeElapsed] = useState(0);
  const [oralizeNote, setOralizeNote] = useState<string | null>(null);
  const [oralizeTarget, setOralizeTarget] = useState<number>(MIN_ORAL_CHARS);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [scriptDraft, setScriptDraft] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // Set as soon as the user changes the script: a late draft fetch must not
  // overwrite what they typed.
  const editedRef = useRef(false);
  // Synchronous guard: state updates are async, so a fast double click could
  // otherwise start two oralize requests before `isOralizing` renders.
  const oralizeInFlightRef = useRef(false);
  const oralizeJobIdRef = useRef<string | null>(null);
  const oralizePollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Resume a running oralize job after refresh/remount.
  useEffect(() => {
    let cancelled = false;
    void listOralizeJobs()
      .then((jobs) => {
        if (cancelled || oralizeJobIdRef.current) return;
        const active = (Array.isArray(jobs) ? jobs : []).find(
          (job) =>
            job.projectId === projectId &&
            (job.status === "queued" || job.status === "running"),
        );
        if (active) {
          pollOralizeJob(active.id, MIN_ORAL_CHARS);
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
      })),
    [localTts.voices],
  );

  useEffect(() => {
    if (localVoices.length === 0) return;
    if (!localVoices.some((voice) => voice.voice_id === selectedVoice)) {
      setSelectedVoice(localVoices[0].voice_id);
    }
  }, [localVoices, selectedVoice]);

  const {
    isGenerating,
    isPlaying,
    generatedAudio,
    hasUnsavedAudio,
    successMsg,
    audioRef,
    getSelectedVoiceName,
    generateSpeech,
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
      ? (content, voiceId, signal) => localTts.generateLong(content, voiceId, undefined, signal)
      : undefined,
    setText,
    setError,
    // A generated 25k script is expensive to recreate: keep it after saving.
    clearTextOnSave: false,
    // Long-form jobs run server-side; keep polling after the panel unmounts.
    abortOnUnmount: false,
  });

  const spokenChars = useMemo(() => text.replace(/\s+/g, "").length, [text]);
  const draftChars = useMemo(() => scriptDraft.replace(/\s+/g, "").length, [scriptDraft]);

  const openScript = (): void => {
    setScriptDraft(text);
    setScriptOpen(true);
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
          applyOralizeResult(job.output, job.output.minChars || targetMinChars);
          return;
        }
        if (job.status === "failed" || job.status === "cancelled") {
          stopOralizePoll();
          oralizeInFlightRef.current = false;
          oralizeJobIdRef.current = null;
          setIsOralizing(false);
          setError(job.error || "生成口播稿失败");
          return;
        }
        // queued/running: keep polling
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

  const handleOralize = async (targetMinChars: number = oralizeTarget): Promise<void> => {
    if (oralizeInFlightRef.current) return;
    if (!docSource.trim()) {
      setError("请先上传 MD/文本 文档");
      return;
    }
    oralizeInFlightRef.current = true;
    setIsOralizing(true);
    setError(null);
    setOralizeNote(null);
    try {
      const job = await startOralizeMarkdown({
        markdown: docSource,
        minChars: targetMinChars,
        skills: useSkillsStore.getState().activeSkillInputs("tts"),
        projectId,
      });
      // Poll in background; survives remount because server owns the job.
      pollOralizeJob(job.id, targetMinChars);
    } catch (err) {
      oralizeInFlightRef.current = false;
      setIsOralizing(false);
      setError(err instanceof Error ? err.message : "生成口播稿失败");
    }
  };

  const selectedOralPreset: OralTargetPreset =
    ORAL_TARGET_PRESETS.find((preset) => preset.minChars === oralizeTarget) ??
    ORAL_TARGET_PRESETS[ORAL_TARGET_PRESETS.length - 1];

  const generateDisabled =
    isGenerating ||
    Boolean(activeTtsJob) ||
    isOralizing ||
    !text.trim() ||
    !selectedVoice ||
    !hasLocalTts;

  return (
    <div className="space-y-3 w-full min-w-0 max-w-full">
      <audio ref={audioRef as React.RefObject<HTMLAudioElement>} onEnded={handleAudioEnded} className="hidden" />

      <Card
        variant="green"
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
      </Card>

      {!hasLocalTts && (
        <Card variant="yellow" padding={2} className="border border-amber-500/30">
          <Text type="supporting" className="text-[10px] text-amber-400">
            本地 indexTTS2 服务不可用。请启动本地配音服务（services/indextts2）后再试。
          </Text>
        </Card>
      )}

      {/* Server-owned jobs first: after a refresh this is where the running
          generation and its progress reappear. */}
      <TtsJobsCard jobs={[...ttsJobs.activeJobs, ...ttsJobs.recentJobs]} onLoad={ttsJobs.loadResult} onRetry={ttsJobs.retry} onCancel={ttsJobs.cancel} />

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
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
              目标时长
            </Text>
            <Text type="supporting" color="secondary" className="text-[9px]">
              已选：{selectedOralPreset.label} · 目标约 {selectedOralPreset.minChars.toLocaleString()} 字
            </Text>
          </div>
          <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="口播稿目标时长">
            {ORAL_TARGET_PRESETS.map((preset) => {
              const selected = oralizeTarget === preset.minChars;
              return (
                <Button
                  key={preset.id}
                  label={preset.label}
                  variant={selected ? "primary" : "secondary"}
                  size="sm"
                  onClick={() => setOralizeTarget(preset.minChars)}
                  isDisabled={isOralizing}
                  aria-pressed={selected}
                  endContent={selected ? <Check size={11} aria-hidden /> : undefined}
                  className={`text-[9px] ${selected ? "ring-1 ring-primary/50" : ""}`}
                />
              );
            })}
          </div>
        </div>
        <Button
          label={
            isOralizing
              ? `AI 改写中… ${oralizeElapsed}s`
              : `AI 生成口播稿（${selectedOralPreset.label}）`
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
          onClick={() => void handleOralize(oralizeTarget)}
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
              正在生成「{selectedOralPreset.label}」口播稿，已用时 {oralizeElapsed}s。
              期间按钮不可重复点击，完成后会自动填入下方口播稿。
            </Text>
          </div>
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
          className={`text-[9px] ${spokenChars >= MIN_ORAL_CHARS ? "text-green-400" : "text-amber-400"}`}
        >
          {spokenChars.toLocaleString()} / {MIN_ORAL_CHARS.toLocaleString()} 字
        </Text>
        <Text type="supporting" color="secondary" className="text-[9px]">
          {spokenChars >= MIN_ORAL_CHARS ? "已达到目标字数" : "低于目标字数，仍可生成"}
        </Text>
      </div>

      {oralizeNote && (
        <Card variant="yellow" padding={2} className="border border-amber-500/30">
          <Text type="supporting" className="text-[9px] text-amber-400">
            {oralizeNote}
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
          className="flex items-center justify-between gap-2 border border-red-500/30"
        >
          <Text type="supporting" className="text-[10px] text-red-400">
            {error}
          </Text>
        </Card>
      )}

      {successMsg && (
        <Card variant="green" padding={2} className="border border-green-500/30">
          <Text type="supporting" className="text-[10px] text-green-400">
            {successMsg}
          </Text>
        </Card>
      )}

      <Button
        label={
          activeTtsJob
            ? activeTtsJob.status === "queued"
              ? "排队中…"
              : "生成中…"
            : isGenerating
              ? "生成中…"
              : "生成语音（后台分段合成）"
        }
        icon={
          isGenerating || activeTtsJob ? (
            <Loader2 size={14} className="animate-spin" aria-hidden />
          ) : (
            <Volume2 size={14} aria-hidden />
          )
        }
        variant="primary"
        size="md"
        onClick={generateSpeech}
        isDisabled={generateDisabled}
        isLoading={isGenerating || Boolean(activeTtsJob)}
        className="w-full"
      />

      {hasUnsavedAudio && (
        <Card
          variant="yellow"
          padding={2}
          className="flex items-center gap-1.5 border border-amber-500/30"
        >
          <AlertTriangle size={12} className="text-amber-400 shrink-0" aria-hidden />
          <Text type="supporting" className="text-[9px] text-amber-400">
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
              subtitle={`${draftChars.toLocaleString()} 字 · 目标 ${MIN_ORAL_CHARS.toLocaleString()} 字`}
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
                rows={22}
                width="100%"
                inputClassName="resize-y border-border/80 bg-bg-1/80"
                style={{
                  minHeight: "58vh",
                  padding: "16px",
                  fontSize: "17px",
                  lineHeight: 1.8,
                  fontWeight: 400,
                }}
              />
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider className="justify-between">
              <Text type="supporting" color="secondary" className="text-[11px]">
                {draftChars.toLocaleString()} / {MIN_ORAL_CHARS.toLocaleString()} 字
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
