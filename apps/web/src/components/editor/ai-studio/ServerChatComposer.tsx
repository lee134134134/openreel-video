import { useEffect, useState, type JSX, type KeyboardEvent } from "react";
import { FileText, Send, Square, X } from "@/icons/lucide-compat";
import { ToolcraftButton as Button, ToolcraftTextAreaControl } from "@openreel/ui";
import { useServerChatStore } from "../../../stores/server-chat-store";
import { adaptArticle } from "../../../services/server-ai/agents";
import { toast } from "../../../stores/notification-store";

export function ServerChatComposer(): JSX.Element {
  const [value, setValue] = useState("");
  const [articleMode, setArticleMode] = useState(false);
  const [adapting, setAdapting] = useState(false);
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
  }, [chatRevision]);

  const submit = async () => {
    const text = value.trim();
    if (!text || sending || unavailable || adapting) return;
    if (articleMode) {
      setAdapting(true);
      try {
        const result = await adaptArticle({ article: text });
        addPlan(result.plan);
        setValue("");
        setArticleMode(false);
        toast.success("文章已改编成分镜", `${result.script.title} · ${result.plan.scenes.length} 个镜头`);
      } catch (error) {
        toast.error("文章改编失败", error instanceof Error ? error.message : undefined);
      } finally {
        setAdapting(false);
      }
      return;
    }
    if (!text && !quote) return;
    setValue("");
    const message = quote && !text ? "请按我的后续要求优化这支成片。" : text;
    await send(message);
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
      {articleMode && (
        <div className="mb-2 rounded-md border border-accent/30 bg-accent-soft px-2.5 py-1.5 text-[10px] leading-relaxed text-accent" aria-label="文章改编模式">
          粘贴一篇文章，AI 会自动改写成剧本：识别反复出现的人物、锁定形象、拆分镜头并规范提示词。生成后分镜卡片可直接确认渲染。
        </div>
      )}
      <ToolcraftTextAreaControl
        ariaLabel={articleMode ? "粘贴文章全文" : "描述想拍的电影"}
        value={value}
        onChange={setValue}
        onKeyDown={onKeyDown}
        rows={articleMode ? 6 : 3}
        isDisabled={unavailable || adapting}
        placeholder={articleMode
          ? "粘贴文章全文（Enter 开始改编，Shift+Enter 换行）…"
          : quote
            ? "告诉 AI 怎么改这支片子：改镜头、改旁白、调时长…"
            : "描述题材、时长、主角和画面风格，Enter 发送…"}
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
        <span className="min-w-0 truncate text-[10px] text-fg-muted">
          {articleMode ? "改编后可逐镜调整再生成" : quote ? "修订分镜确认后才会重新生成" : "分镜确认后才会生成电影镜头与配音"}
        </span>
        {sending ? (
          <Button label="停止" size="sm" variant="secondary" className="ml-auto" onClick={stop} icon={<Square size={12} aria-hidden />} />
        ) : (
          <Button
            label={adapting ? "改编中…" : articleMode ? "改编" : "发送"}
            size="sm"
            variant="primary"
            className="ml-auto"
            isDisabled={!value.trim() || unavailable || adapting}
            onClick={() => void submit()}
            icon={<Send size={12} aria-hidden />}
          />
        )}
      </div>
    </div>
  );
}
