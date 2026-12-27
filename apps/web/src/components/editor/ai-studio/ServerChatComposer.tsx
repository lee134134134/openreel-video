import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { FileText, ImagePlus, Paperclip, Send, Square, X } from "@/icons/lucide-compat";
import { ToolcraftButton as Button, ToolcraftTextAreaControl } from "@openreel/ui";
import { useServerChatStore } from "../../../stores/server-chat-store";
import { useSkillsStore } from "../../../stores/skills-store";
import { adaptArticle, describeImage, uploadSourceFile, type UploadDTO } from "../../../services/server-ai/agents";
import {
  ATTACHMENT_ACCEPT,
  MAX_DOC_BYTES,
  attachmentKind,
  buildAttachmentContext,
  type ComposerAttachment,
} from "./attachment-context";
import { toast } from "../../../stores/notification-store";

export type KeyImageUseMode = "auto" | "character" | "style" | "keyframe";

/** Default long-form narration profile for 视频生成: ~3,500 chars, natural pace, 88% speech. */
export const DEFAULT_NARRATION_CHARS = 3_500;
export const DEFAULT_SPEECH_RATIO = 0.88;
export const DEFAULT_NARRATION_PROFILE = "通用解说/图文 · 自然节奏 · 说话占 88%";

const KEY_IMAGE_MODES: ReadonlyArray<{ id: KeyImageUseMode; label: string; hint: string }> = [
  { id: "auto", label: "自动判断", hint: "图片够每个镜头一张就逐镜当关键帧，否则当参考图" },
  { id: "character", label: "数字人 / 角色参考", hint: "锁定人物面部、发型与服装，全片保持同一个数字人主角" },
  { id: "style", label: "画面风格 / 精致度参考", hint: "锁定光线、色彩、质感与构图精致度，不照抄人物" },
  { id: "keyframe", label: "逐镜关键帧", hint: "图片按顺序逐镜作为该镜头首帧" },
];

export function ServerChatComposer(): JSX.Element {
  const [value, setValue] = useState("");
  const [articleMode, setArticleMode] = useState(false);
  const [adapting, setAdapting] = useState(false);
  const [keyImages, setKeyImages] = useState<UploadDTO[]>([]);
  const [keyImageMode, setKeyImageMode] = useState<KeyImageUseMode>("auto");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [describing, setDescribing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const chatRevision = useServerChatStore((state) => state.chatRevision);
  const sending = useServerChatStore((state) => state.sending);
  const send = useServerChatStore((state) => state.send);
  const stop = useServerChatStore((state) => state.stop);
  const addPlan = useServerChatStore((state) => state.addPlan);
  const quote = useServerChatStore((state) => state.quote);
  const setQuote = useServerChatStore((state) => state.setQuote);
  const unavailable = useServerChatStore((state) => state.health?.ok === false);

  useEffect(() => {
    setValue("");
    setAttachments([]);
  }, [chatRevision]);

  const submit = async () => {
    const text = value.trim();
    if ((!text && attachments.length === 0 && !quote) || sending || unavailable || adapting || describing) return;
    const images = attachments.filter((attachment) => attachment.kind === "image");
    const docs = attachments.filter((attachment) => attachment.kind === "doc");

    if (articleMode) {
      const article = [
        text,
        ...docs.map((doc) => `【附件：${doc.filename}】\n${doc.content ?? ""}`),
      ].filter(Boolean).join("\n\n");
      if (!article) {
        toast.error("文章改编需要正文", "粘贴文章，或上传 md/txt 文档");
        return;
      }
      setAdapting(true);
      try {
        const keyImageUrls = [
          ...keyImages.map((image) => image.url),
          ...images.map((image) => image.url).filter((url): url is string => Boolean(url)),
        ];
        const result = await adaptArticle({
          article,
          title: undefined,
          targetDurationSec: undefined,
          narrationChars: DEFAULT_NARRATION_CHARS,
          speechRatio: DEFAULT_SPEECH_RATIO,
          narrationProfile: DEFAULT_NARRATION_PROFILE,
          skills: useSkillsStore.getState().activeSkillInputs("video"),
          keyImages: keyImageUrls.length ? keyImageUrls : undefined,
          keyImageMode: keyImageUrls.length ? keyImageMode : undefined,
        });
        addPlan(result.plan);
        setValue("");
        setKeyImages([]);
        setAttachments([]);
        setKeyImageMode("auto");
        setArticleMode(false);
        toast.success("文章已改编成分镜", `${result.script.title} · ${result.plan.scenes.length} 个镜头`);
      } catch (error) {
        toast.error("文章改编失败", error instanceof Error ? error.message : undefined);
      } finally {
        setAdapting(false);
      }
      return;
    }

    // Vision pass: text-only agent models cannot see images, so describe them
    // first and hand the agent the description plus the uploaded URL.
    const descriptions: Record<string, string> = {};
    if (images.length) {
      setDescribing(true);
      try {
        for (const image of images) {
          if (!image.url) continue;
          try {
            descriptions[image.id] = (await describeImage(image.url)).description;
          } catch (error) {
            toast.error("图片识别失败", `${image.filename}：${error instanceof Error ? error.message : "未知错误"}`);
          }
        }
      } finally {
        setDescribing(false);
      }
    }

    const narrationHint = docs.length
      ? `【默认旁白配置】${DEFAULT_NARRATION_PROFILE}，台词约 ${DEFAULT_NARRATION_CHARS.toLocaleString()} 字；调用 adapt_article_to_video 时传入 narrationChars=${DEFAULT_NARRATION_CHARS}、speechRatio=${DEFAULT_SPEECH_RATIO}、narrationProfile="${DEFAULT_NARRATION_PROFILE}"。`
      : "";
    const message = [
      quote && !text ? "请按我的后续要求优化这支成片。" : text,
      narrationHint,
      buildAttachmentContext(attachments, descriptions),
    ].filter(Boolean).join("\n\n");
    setValue("");
    setAttachments([]);
    await send(message);
  };

  const attachFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const kind = attachmentKind(file);
        if (!kind) {
          toast.error("不支持的附件类型", `${file.name}：仅支持图片和 md/txt 文档`);
          continue;
        }
        if (kind === "doc") {
          if (file.size > MAX_DOC_BYTES) {
            toast.error("文档过大", `${file.name} 超过 ${Math.round(MAX_DOC_BYTES / 1_000_000)} MB`);
            continue;
          }
          const content = await file.text();
          setAttachments((current) => [
            ...current,
            { id: crypto.randomUUID(), kind, filename: file.name, content, byteSize: file.size },
          ]);
        } else {
          const uploaded = await uploadSourceFile(file);
          setAttachments((current) => [
            ...current,
            { id: crypto.randomUUID(), kind, filename: uploaded.filename, url: uploaded.url, byteSize: file.size },
          ]);
        }
      }
    } catch (error) {
      toast.error("附件上传失败", error instanceof Error ? error.message : undefined);
    } finally {
      setUploading(false);
    }
  };

  const attachKeyImages = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const uploaded = await uploadSourceFile(file);
        setKeyImages((current) => [...current, uploaded]);
      }
    } catch (error) {
      toast.error("关键图片上传失败", error instanceof Error ? error.message : undefined);
    } finally {
      setUploading(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div className="shrink-0 border-t border-border bg-bg-1 p-3">
      {quote && !articleMode && (
        <div className="mb-2 flex items-center gap-2 rounded-md border border-accent/30 bg-accent-soft px-2.5 py-1.5" aria-label="已引用电影成片">
          <span className="min-w-0 flex-1 truncate text-[10px] text-accent">
            引用成片：{quote.title}
          </span>
          <button
            type="button"
            aria-label="移除引用"
            onClick={() => setQuote(null)}
            className="shrink-0 rounded text-accent hover:bg-accent/10"
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5" aria-label="待发送附件">
          {attachments.map((attachment) => (
            <span
              key={attachment.id}
              className="inline-flex max-w-48 items-center gap-1 rounded border border-border bg-bg-2 px-1.5 py-0.5 text-[10px] text-fg-muted"
            >
              {attachment.kind === "image" ? <ImagePlus size={10} aria-hidden /> : <FileText size={10} aria-hidden />}
              <span className="truncate">{attachment.filename}</span>
              <button
                type="button"
                aria-label={`移除 ${attachment.filename}`}
                onClick={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
                className="shrink-0 rounded hover:bg-bg-1"
              >
                <X size={10} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
      {articleMode && (
        <div className="mb-2 rounded-md border border-accent/30 bg-accent-soft px-2.5 py-1.5 text-[10px] leading-relaxed text-accent" aria-label="文章改编模式">
          粘贴一篇文章（可选附上关键图片），AI 会按「{DEFAULT_NARRATION_PROFILE}」约 {DEFAULT_NARRATION_CHARS.toLocaleString()} 字改写成剧本：识别反复出现的人物、锁定形象、拆分镜头并规范提示词。生成后分镜卡片可直接确认渲染。
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {keyImages.map((image) => (
              <span key={image.id} className="inline-flex max-w-40 items-center gap-1 rounded border border-accent/40 bg-bg-1/60 px-1.5 py-0.5 text-[10px] text-fg-muted">
                <span className="truncate">{image.filename}</span>
                <button
                  type="button"
                  aria-label={`移除 ${image.filename}`}
                  onClick={() => setKeyImages((current) => current.filter((item) => item.id !== image.id))}
                  className="shrink-0 rounded hover:bg-accent/10"
                >
                  <X size={10} aria-hidden />
                </button>
              </span>
            ))}
            <button
              type="button"
              disabled={uploading || adapting}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded border border-accent/40 px-1.5 py-0.5 text-[10px] text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
            >
              <ImagePlus size={11} aria-hidden />
              {uploading ? "上传中…" : "关键图片"}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              className="hidden"
              onChange={(event) => {
                void attachKeyImages(event.target.files);
                event.target.value = "";
              }}
            />
          </div>
          <div className="mt-1.5 space-y-1" aria-label="图片用途">
            <div className="text-[10px] text-fg-muted">上传图片的用途（数字人角色 / 画面风格 / 关键帧）</div>
            <div className="flex flex-wrap items-center gap-1">
              {KEY_IMAGE_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  title={mode.hint}
                  aria-pressed={keyImageMode === mode.id}
                  onClick={() => setKeyImageMode(mode.id)}
                  className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                    keyImageMode === mode.id
                      ? "border-accent/60 bg-accent px-1.5 text-white"
                      : "border-accent/30 text-accent hover:bg-accent/10"
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            <div className="text-[10px] leading-snug text-fg-muted">
              {KEY_IMAGE_MODES.find((mode) => mode.id === keyImageMode)?.hint}
            </div>
          </div>
        </div>
      )}
      <ToolcraftTextAreaControl
        ariaLabel={articleMode ? "粘贴文章/MD全文" : "描述想拍的电影"}
        value={value}
        onChange={setValue}
        onKeyDown={onKeyDown}
        rows={articleMode ? 6 : 3}
        isDisabled={unavailable || adapting}
        placeholder={articleMode
          ? "粘贴文章或 Markdown 全文（也可点下方上传 .md/.txt），Enter 开始改编，Shift+Enter 换行…"
          : quote
            ? "告诉 AI 怎么改这支片子：改镜头、改旁白、调时长…"
            : "一句话/一段话描述要拍的片子（也可上传 .md/.txt），Enter 发送…"}
        inputClassName="max-h-48 min-h-20 resize-none text-[12px]"
      />
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          aria-pressed={articleMode}
          disabled={adapting || sending}
          onClick={() => setArticleMode((current) => !current)}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors ${
            articleMode
              ? "border-accent/50 bg-accent-soft text-accent"
              : "border-border text-fg-muted hover:border-accent/40 hover:text-fg"
          }`}
        >
          <FileText size={11} aria-hidden />
          文章改编
        </button>
        <button
          type="button"
          disabled={uploading || adapting || sending}
          onClick={() => attachInputRef.current?.click()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[10px] text-fg-muted transition-colors hover:border-accent/40 hover:text-fg disabled:opacity-50"
        >
          <Paperclip size={11} aria-hidden />
          {uploading ? "上传中…" : articleMode ? "上传 MD / 附件" : "附件"}
        </button>
        <input
          ref={attachInputRef}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          multiple
          className="hidden"
          onChange={(event) => {
            void attachFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <span className="min-w-0 truncate text-[10px] text-fg-muted">
          {describing
            ? "正在识别图片内容…"
            : articleMode
              ? "改编后可逐镜调整再生成"
              : quote
                ? "修订分镜确认后才会重新生成"
                : "支持图片与 md 附件 · 分镜确认后才会生成电影镜头与配音"}
        </span>
        {sending ? (
          <Button label="停止" size="sm" variant="secondary" className="ml-auto" onClick={stop} icon={<Square size={12} aria-hidden />} />
        ) : (
          <Button
            label={describing ? "识别中…" : adapting ? "改编中…" : articleMode ? "改编" : "发送"}
            size="sm"
            variant="primary"
            className="ml-auto"
            isDisabled={(!value.trim() && attachments.length === 0) || unavailable || adapting || describing}
            onClick={() => void submit()}
            icon={<Send size={12} aria-hidden />}
          />
        )}
      </div>
    </div>
  );
}
