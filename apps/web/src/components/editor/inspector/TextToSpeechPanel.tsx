import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Mic,
  Loader2,
  Volume2,
  Settings,
  Sparkles,
  AlertTriangle,
  FileText,
  Upload,
} from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftCard as Card } from "@openreel/ui";
import { ToolcraftIconButton as IconButton } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { ToolcraftTextAreaControl } from "@openreel/ui";
import { ToolcraftSegmentedControl } from "@openreel/ui";
import { MockToggle } from "./shell/InspectorControls";
import { useSettingsStore } from "../../../stores/settings-store";
import { useElevenLabsApi } from "./hooks/useElevenLabsApi";
import { useIndexTts2Api } from "./hooks/useIndexTts2Api";
import { useTtsActions } from "./hooks/useTtsActions";
import { VoiceBrowser } from "./VoiceBrowser";
import { ModelSelector } from "./ModelSelector";
import { EnhancedTextPreview } from "./EnhancedTextPreview";
import { AudioResult } from "./AudioResult";
import { oralizeMarkdown } from "../../../services/server-ai/tts";
import type { ElevenLabsVoice } from "./tts-types";

type TtsMode = "text" | "document";

const MODES: ReadonlyArray<{ value: TtsMode; label: string }> = [
  { value: "text", label: "文本输入" },
  { value: "document", label: "MD 文档" },
];

/** Target spoken length for an oral script generated from a document. */
const MIN_ORAL_CHARS = 25_000;
/** Above this length the server-side long-form pipeline is used. */
const LONG_FORM_THRESHOLD = 1_200;
/** Text-mode input cap (ElevenLabs limits a single request to 5k). */
const TEXT_MAX_CHARS = 5_000;

export const TextToSpeechPanel: React.FC = () => {
  const {
    defaultLlmProvider,
    llmBaseUrl,
    llmModel,
    openSettings,
    settingsOpen,
    configuredServices,
    elevenLabsModel,
    favoriteVoices,
  } = useSettingsStore();

  const hasElevenLabsKey = configuredServices.includes("elevenlabs");
  const localTts = useIndexTts2Api();
  const hasLocalTts = localTts.available;
  const hasTtsEngine = hasLocalTts || hasElevenLabsKey;

  const [mode, setMode] = useState<TtsMode>("text");
  const [text, setText] = useState("");
  const [selectedVoice, setSelectedVoice] = useState<string>(
    favoriteVoices.length > 0 ? favoriteVoices[0].voiceId : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [enhanceText, setEnhanceText] = useState(false);
  const [enhancedPreview, setEnhancedPreview] = useState<string | null>(null);
  const [docName, setDocName] = useState<string | null>(null);
  const [docSource, setDocSource] = useState("");
  const [isOralizing, setIsOralizing] = useState(false);
  const [oralizeElapsed, setOralizeElapsed] = useState(0);
  const [oralizeNote, setOralizeNote] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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

  const {
    allVoices,
    allModels,
    isLoadingVoices,
    isLoadingModels,
    generateWithElevenLabs,
    enhanceViaLlm,
  } = useElevenLabsApi({
    hasElevenLabsKey,
    settingsOpen,
    elevenLabsModel,
    defaultLlmProvider,
    llmBaseUrl,
    llmModel,
  });

  // indexTTS2 is the project standard; ElevenLabs voices only show when the
  // local service is unavailable.
  const localVoices = useMemo<ElevenLabsVoice[]>(
    () =>
      localTts.voices.map((voice) => ({
        voice_id: voice.id,
        name: voice.label,
        category: "local",
        labels: {},
      })),
    [localTts.voices],
  );
  const displayVoices = hasLocalTts ? localVoices : allVoices;

  useEffect(() => {
    if (!hasLocalTts || localVoices.length === 0) return;
    if (!localVoices.some((voice) => voice.voice_id === selectedVoice)) {
      setSelectedVoice(localVoices[0].voice_id);
    }
  }, [hasLocalTts, localVoices, selectedVoice]);

  const {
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
  } = useTtsActions({
    selectedVoice,
    text,
    enhanceText: mode === "text" && enhanceText,
    enhancedPreview,
    allVoices: displayVoices,
    favoriteVoices,
    generateWithElevenLabs,
    // Long scripts go through /tts/speak (markdown normalization + chunking);
    // short input keeps the direct /tts/synthesize path.
    generateWithLocalTts: hasLocalTts
      ? (content, voiceId, signal) =>
          content.length > LONG_FORM_THRESHOLD
            ? localTts.generateLong(content, voiceId, undefined, signal)
            : localTts.generate(content, voiceId)
      : undefined,
    enhanceViaLlm,
    setText,
    setError,
    setEnhancedPreview,
    // A generated 25k script is expensive to recreate: keep it after saving.
    clearTextOnSave: mode === "text",
    // Long-form jobs run server-side; keep polling after the panel unmounts.
    abortOnUnmount: mode === "text",
  });

  const getSelectedModelName = (): string => {
    const model = allModels.find((m) => m.model_id === elevenLabsModel);
    if (model) return model.name;
    return elevenLabsModel;
  };

  const charCount = text.length;
  const spokenChars = useMemo(() => text.replace(/\s+/g, "").length, [text]);
  const maxChars = mode === "text" ? TEXT_MAX_CHARS : undefined;

  const pickDocument = async (file: File | null): Promise<void> => {
    if (!file) return;
    setError(null);
    setOralizeNote(null);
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

  const handleOralize = async (): Promise<void> => {
    if (!docSource.trim()) {
      setError("请先上传 MD/文本 文档");
      return;
    }
    setIsOralizing(true);
    setError(null);
    setOralizeNote(null);
    try {
      const result = await oralizeMarkdown({ markdown: docSource, minChars: MIN_ORAL_CHARS });
      setText(result.script);
      if (result.warning) {
        setOralizeNote(result.warning);
      } else if (!result.meetsMinimum) {
        setOralizeNote(`当前 ${result.chars} 字，未达到 ${MIN_ORAL_CHARS} 字`);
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
    (mode === "text"
      ? !hasTtsEngine || (enhanceText && !enhancedPreview)
      : !hasLocalTts);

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
              文本转语音
            </Text>
            <Text type="supporting" color="secondary" display="block" className="text-[9px]">
              {hasLocalTts ? "本地 indexTTS2 语音生成" : "使用自有密钥的 ElevenLabs 语音生成"}
            </Text>
          </div>
        </div>
        <IconButton
          label="API 密钥设置"
          icon={<Settings size={14} aria-hidden />}
          variant="ghost"
          size="sm"
          onClick={() => openSettings("api-keys")}
          className="text-fg-3 hover:text-fg"
        />
      </Card>

      {!hasTtsEngine && (
        <Card variant="yellow" padding={2} className="border border-amber-500/30">
          <Text type="supporting" className="text-[10px] text-amber-400">
            本地 indexTTS2 服务不可用，且未配置 ElevenLabs API 密钥。请启动本地配音服务（services/indextts2）后再试。
          </Text>
        </Card>
      )}

      <ToolcraftSegmentedControl
        ariaLabel="转语音模式"
        options={MODES}
        value={mode}
        onChange={(value) => {
          setMode(value);
          setError(null);
          setOralizeNote(null);
        }}
      />

      {mode === "text" ? (
        <div className="space-y-2">
          <ToolcraftTextAreaControl
            label="文本"
            value={text}
            onChange={(value) => {
              setText(value);
              setEnhancedPreview(null);
            }}
            placeholder="输入要转换为语音的文本…"
            maxLength={maxChars}
            rows={4}
            width="100%"
          />
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <MockToggle
                ariaLabel="Enhance for TTS"
                checked={enhanceText}
                onChange={setEnhanceText}
              />
              <Text
                type="supporting"
                color="secondary"
                className="flex items-center gap-1 text-[9px] cursor-pointer"
                onClick={() => setEnhanceText(!enhanceText)}
              >
                <Sparkles size={10} className={enhanceText ? "text-amber-400" : ""} aria-hidden />
                为 TTS 增强
              </Text>
            </div>
            <Text
              type="supporting"
              className={`text-[9px] ${charCount > TEXT_MAX_CHARS * 0.9 ? "text-red-400" : "text-fg-3"}`}
            >
              {charCount}/{TEXT_MAX_CHARS}
            </Text>
          </div>

          {enhancedPreview && enhanceText && (
            <EnhancedTextPreview
              enhancedPreview={enhancedPreview}
              onUpdate={setEnhancedPreview}
              onDiscard={() => setEnhancedPreview(null)}
            />
          )}
        </div>
      ) : (
        <div className="space-y-2">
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
                  ? `AI 改写中… ${oralizeElapsed}s（约 2.5 万字，需要几分钟）`
                  : "AI 生成口播稿（约 2.5 万字）"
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
              onClick={() => void handleOralize()}
              isDisabled={isOralizing || !docSource.trim()}
              isLoading={isOralizing}
              className="w-full"
            />
          </Card>

          <ToolcraftTextAreaControl
            label="口播稿"
            value={text}
            onChange={(value) => {
              setText(value);
              setOralizeNote(null);
            }}
            placeholder="上传文档后点击生成，或直接粘贴/编辑口播稿…"
            rows={10}
            width="100%"
          />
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

          {!hasLocalTts && (
            <Card variant="yellow" padding={2} className="border border-amber-500/30">
              <Text type="supporting" className="text-[9px] text-amber-400">
                长文档合成需要本地 indexTTS2 服务；ElevenLabs 单次请求不支持 1.5 万字。
              </Text>
            </Card>
          )}

          <Text type="supporting" color="secondary" className="text-[9px] leading-relaxed">
            长文在服务端按句分段合成并缓存重复片段；本机 CPU 约 1 分钟/短句，2.5 万字可能需要数小时，
            任务在后台运行，可切换页签，完成后音频会自动出现。
          </Text>
        </div>
      )}

      <VoiceBrowser
        selectedVoice={selectedVoice}
        onSelectVoice={setSelectedVoice}
        allVoices={displayVoices}
        isLoadingVoices={hasLocalTts ? localTts.isLoading : isLoadingVoices}
      />

      {hasElevenLabsKey && !hasLocalTts && mode === "text" && (
        <ModelSelector allModels={allModels} isLoadingModels={isLoadingModels} />
      )}

      {error && (
        <Card
          variant="red"
          padding={2}
          className="flex items-center justify-between gap-2 border border-red-500/30"
        >
          <Text type="supporting" className="text-[10px] text-red-400">
            {error}
          </Text>
          {(error.includes("API key") || error.includes("API 密钥") || error.includes("Session locked") || error.includes("Unlock") || error.includes("大模型")) && (
            <Button
              label="打开设置"
              variant="secondary"
              size="sm"
              onClick={() => openSettings("api-keys")}
              className="shrink-0 text-[9px]"
            />
          )}
        </Card>
      )}

      {successMsg && (
        <Card variant="green" padding={2} className="border border-green-500/30">
          <Text type="supporting" className="text-[10px] text-green-400">
            {successMsg}
          </Text>
        </Card>
      )}

      {mode === "text" && enhanceText && !enhancedPreview && (
        <Button
          label={isEnhancing ? "增强中…" : "增强文本"}
          icon={
            isEnhancing ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={14} aria-hidden />
            )
          }
          variant="primary"
          size="md"
          onClick={handleEnhance}
          isDisabled={isEnhancing || !text.trim()}
          isLoading={isEnhancing}
          className="w-full"
        />
      )}

      <Button
        label={isGenerating ? "生成中…" : mode === "document" ? "生成语音（长文分段合成）" : "生成语音"}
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

      <Text type="supporting" color="secondary" display="block" className="text-[9px] text-center">
        {hasLocalTts ? "Powered by indexTTS2（本地服务）" : `Powered by ElevenLabs · ${getSelectedModelName()}`}
      </Text>
    </div>
  );
};

export default TextToSpeechPanel;
