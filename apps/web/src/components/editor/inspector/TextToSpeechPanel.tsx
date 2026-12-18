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
import { useProjectStore } from "../../../stores/project-store";
import { useIndexTts2Api } from "./hooks/useIndexTts2Api";
import { useTtsJobs } from "./hooks/useTtsJobs";
import { useTtsActions } from "./hooks/useTtsActions";
import { VoiceBrowser } from "./VoiceBrowser";
import { AudioResult } from "./AudioResult";
import { TtsJobsCard } from "./TtsJobsCard";
import { getScriptDraft, oralizeMarkdown, saveScriptDraft } from "../../../services/server-ai/tts";
import { apiRequest } from "../../../services/server-ai/api";
import type { ElevenLabsVoice } from "./tts-types";

/** Target spoken length for an oral script generated from a document. */
const MIN_ORAL_CHARS = 25_000;
/** Above this length the server-side long-form pipeline is used. */
const LONG_FORM_THRESHOLD = 1_200;

/**
 * Minimal TTS workspace: one document in, one oral script out, one voice track.
 *
 * Only two transformations are supported here:
 *   1. MD 文档 -> 口播稿 (LLM rewrite, editable)
 *   2. 口播稿 -> 语音 (local indexTTS2, long-form background job)
 */
export const TextToSpeechPanel: React.FC = () => {
  const { favoriteVoices } = useSettingsStore();
  const projectId = useProjectStore((state) => state.project.id);
  const localTts = useIndexTts2Api();
  const ttsJobs = useTtsJobs();
  const hasLocalTts = localTts.available;

  const [text, setText] = useState("");
  const [selectedVoice, setSelectedVoice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [docName, setDocName] = useState<string | null>(null);
  const [docSource, setDocSource] = useState("");
  const [isOralizing, setIsOralizing] = useState(false);
  const [oralizeElapsed, setOralizeElapsed] = useState(0);
  const [oralizeNote, setOralizeNote] = useState<string | null>(null);
  const [faceImage, setFaceImage] = useState("");
  const [voiceoverVideoBusy, setVoiceoverVideoBusy] = useState(false);
  const [voiceoverVideoResult, setVoiceoverVideoResult] = useState<string | null>(null);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [scriptDraft, setScriptDraft] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // Set as soon as the user changes the script: a late draft fetch must not
  // overwrite what they typed.
  const editedRef = useRef(false);

  // Restore the saved 口播稿 draft for this project after a refresh/remount.
  useEffect(() => {
    let cancelled = false;
    editedRef.current = false;
    void getScriptDraft(projectId)
      .then((draft) => {
        if (cancelled || editedRef.current) return;
        if (!draft) {
          // Project switch: never leave the previous project's script on screen.
          setText("");
          setDocName(null);
          setDocSource("");
          return;
        }
        setText(draft.script ?? "");
        setDocName(draft.docName ?? null);
        setDocSource(draft.docSource ?? "");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Persist quietly: a save failure is surfaced in the panel's error card but
  // never blocks editing or generation.
  const persistDraft = (script: string): void => {
    void saveScriptDraft({ projectId, script, docName, docSource }).catch((err: unknown) => {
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
    // Long scripts go through /tts/speak (markdown normalization + chunking);
    // short input keeps the direct /tts/synthesize path.
    generateWithLocalTts: hasLocalTts
      ? (content, voiceId, signal) =>
          content.length > LONG_FORM_THRESHOLD
            ? localTts.generateLong(content, voiceId, undefined, signal)
            : localTts.generate(content, voiceId)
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
    persistDraft(scriptDraft);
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
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取文档失败");
    }
  };

  const handleOralize = async (targetMinChars: number = MIN_ORAL_CHARS): Promise<void> => {
    if (!docSource.trim()) {
      setError("请先上传 MD/文本 文档");
      return;
    }
    setIsOralizing(true);
    setError(null);
    setOralizeNote(null);
    try {
      const result = await oralizeMarkdown({
        markdown: docSource,
        minChars: targetMinChars,
        skills: useSkillsStore.getState().activeSkillInputs("tts"),
      });
      editedRef.current = true;
      setText(result.script);
      persistDraft(result.script);
      if (result.warning) {
        setOralizeNote(result.warning);
      } else if (!result.meetsMinimum) {
        setOralizeNote(`当前 ${result.chars} 字，未达到 ${targetMinChars} 字`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成口播稿失败");
    } finally {
      setIsOralizing(false);
    }
  };

  const generateDisabled =
    isGenerating ||
    isOralizing ||
    !text.trim() ||
    !selectedVoice ||
    !hasLocalTts;

  const runVoiceoverVideo = async (): Promise<void> => {
    if (!text.trim()) {
      setError("请先输入或生成口播稿");
      return;
    }
    setVoiceoverVideoBusy(true);
    setError(null);
    setVoiceoverVideoResult(null);
    try {
      const result = await apiRequest<any>("/videogen/voiceover/run", {
        method: "POST",
        body: JSON.stringify({
          markdown: text,
          faceImage: faceImage.trim() || undefined,
          voiceId: selectedVoice || undefined,
        }),
      });
      const videoUrl = result?.video?.videoUrl || result?.audio?.url;
      setVoiceoverVideoResult(videoUrl ? String(videoUrl) : "已提交生成");
      // show result URL/message in result box
    } catch (err) {
      setError(err instanceof Error ? err.message : "数字人口播生成失败");
    } finally {
      setVoiceoverVideoBusy(false);
    }
  };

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
        <Button
          label={
            isOralizing
              ? `AI 改写中… ${oralizeElapsed}s`
              : "AI 生成口播稿（默认 2.5 万字）"
          }
          icon={
            isOralizing ? (
              <Loader2 size={13} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={13} aria-hidden />
            )
          }
          variant="secondary"
          size="md"
          onClick={() => void handleOralize(MIN_ORAL_CHARS)}
          isDisabled={isOralizing || !docSource.trim()}
          isLoading={isOralizing}
          className="w-full"
        />
        <div className="grid grid-cols-3 gap-1.5">
          <Button label="短视频 60s" variant="secondary" size="sm" onClick={() => void handleOralize(220)} isDisabled={isOralizing || !docSource.trim()} className="text-[9px]" />
          <Button label="3 分钟" variant="secondary" size="sm" onClick={() => void handleOralize(700)} isDisabled={isOralizing || !docSource.trim()} className="text-[9px]" />
          <Button label="10 分钟" variant="secondary" size="sm" onClick={() => void handleOralize(2200)} isDisabled={isOralizing || !docSource.trim()} className="text-[9px]" />
        </div>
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
        长文在服务端按句分段合成并缓存重复片段；本机 CPU 约 1 分钟/短句，2.5 万字可能需要数小时，
        任务在后台运行，可切换页签，完成后音频会自动出现。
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

      <TtsJobsCard jobs={[...ttsJobs.activeJobs, ...ttsJobs.recentJobs]} onLoad={ttsJobs.loadResult} onRetry={ttsJobs.retry} onCancel={ttsJobs.cancel} />

      <Button
        label={isGenerating ? "生成中…" : "生成语音（长文分段合成）"}
        icon={
          isGenerating ? (
            <Loader2 size={14} className="animate-spin" aria-hidden />
          ) : (
            <Volume2 size={14} aria-hidden />
          )
        }
        variant="primary"
        size="md"
        onClick={generateSpeech}
        isDisabled={generateDisabled}
        isLoading={isGenerating}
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
      )}

      <Card variant="default" padding={2} className="space-y-2 border border-border/70">
        <div className="flex items-center justify-between gap-2">
          <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
            数字人口播（M6）
          </Text>
          <Text type="supporting" color="secondary" className="text-[9px]">
            文本→TTS→可选口型视频
          </Text>
        </div>
        <input
          value={faceImage}
          onChange={(e) => setFaceImage(e.target.value)}
          placeholder="参考人像路径/URL（可选，填写后生成口型视频）"
          className="w-full rounded-md border border-border/70 bg-bg-2 px-2 py-1.5 text-[10px] text-fg outline-none placeholder:text-fg-3"
        />
        <Button
          label={voiceoverVideoBusy ? "口播生成中…" : "一键生成口播（音频/视频）"}
          icon={voiceoverVideoBusy ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Sparkles size={13} aria-hidden />}
          variant="secondary"
          size="md"
          onClick={() => void runVoiceoverVideo()}
          isDisabled={voiceoverVideoBusy || !text.trim()}
          isLoading={voiceoverVideoBusy}
          className="w-full"
        />
        {voiceoverVideoResult && (
          <Text type="supporting" className="text-[9px] text-green-400 break-all">
            产物：{voiceoverVideoResult}
          </Text>
        )}
      </Card>

      <Text type="supporting" color="secondary" display="block" className="text-[9px] text-center">
        Powered by indexTTS2（本地服务）
      </Text>

      <Dialog
        isOpen={scriptOpen}
        onOpenChange={(open) => {
          if (!open) setScriptOpen(false);
        }}
        width={960}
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
            <LayoutContent className="flex flex-col p-4">
              <ToolcraftTextAreaControl
                label="口播稿"
                isLabelHidden
                value={scriptDraft}
                onChange={setScriptDraft}
                placeholder="粘贴或编辑口播稿…"
                rows={20}
                width="100%"
              />
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider className="justify-between">
              <Text type="supporting" color="secondary" className="text-[9px]">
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
