import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { AlertCircle, Bot, RefreshCw, Sparkles, Star, X } from "@/icons/lucide-compat";
import { ToolcraftButton as Button, ToolcraftIconButton as IconButton } from "@openreel/ui";
import { useServerChatStore, type PlanArtifact, type ServerChatMessage } from "../../../stores/server-chat-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { useVideogenFavoritesStore } from "../../../stores/videogen-favorites-store";
import { StoryboardPlanCard } from "./StoryboardPlanCard";
import { RenderJobChip } from "./RenderJobChip";
import { RenderedVideoCard } from "./RenderedVideoCard";
import { useProjectStore } from "../../../stores/project-store";
import { isJobVisibleSince } from "../../../stores/videogen-jobs-store";
import type { VideogenJobDTO } from "@openreel/plugin-sdk";

const SUGGESTIONS = [
  "拍一部 30 秒的城市清晨短片，纪实旁白，真实自然光",
  "做一支 16:9 的咖啡店开业电影感短片，温暖日常",
  "生成 4 个镜头的产品故事，写实摄影，画面里不要文字",
];

type ThreadItem =
  | { kind: "message"; at: number; order: number; message: ServerChatMessage }
  | { kind: "plan"; at: number; order: number; artifact: PlanArtifact }
  | { kind: "job"; at: number; order: number; job: VideogenJobDTO };

/** Single chronological stream: chat bubbles, storyboard plans, render
 * jobs and finished videos interleave in the order they happened, so a
 * generated video sits right where that turn of the conversation was. */
function useThreadItems(focusedJobId?: string): ThreadItem[] {
  const messages = useServerChatStore((state) => state.messages);
  const plans = useServerChatStore((state) => state.plans);
  const jobs = useVideogenJobsStore((state) => state.jobs);
  const jobsCreatedAfter = useVideogenJobsStore((state) => state.jobsCreatedAfterByProject);
  const projectId = useProjectStore((state) => state.project.id);
  return useMemo(() => {
    const items: ThreadItem[] = [];
    messages.forEach((message, index) => {
      items.push({ kind: "message", at: message.createdAt, order: index, message });
    });
    plans.forEach((artifact, index) => {
      items.push({ kind: "plan", at: artifact.createdAt, order: index, artifact });
    });
    Object.values(jobs)
      .filter((job) => job.id === focusedJobId || isJobVisibleSince(job, jobsCreatedAfter[projectId] ?? 0))
      .forEach((job, index) => {
        items.push({ kind: "job", at: Date.parse(job.createdAt) || 0, order: index, job });
      });
    return items.sort((a, b) => a.at - b.at || a.order - b.order);
  }, [messages, plans, jobs, jobsCreatedAfter, projectId, focusedJobId]);
}

export function ServerChatThread({
  focusedJobId,
  focusedSceneIndex,
}: {
  focusedJobId?: string;
  focusedSceneIndex?: number;
}): JSX.Element {
  const items = useThreadItems(focusedJobId);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const favoriteCount = useVideogenFavoritesStore((state) => state.favoriteVideogenJobIds.length);
  const threadItems = useMemo(() => {
    if (!onlyFavorites) return items;
    const favoriteIds = useVideogenFavoritesStore.getState().favoriteVideogenJobIds;
    return items.filter((item) => item.kind !== "job" || favoriteIds.includes(item.job.id));
  }, [items, onlyFavorites, favoriteCount]);
  const thinking = useServerChatStore((state) => state.thinking);
  const error = useServerChatStore((state) => state.error);
  const clearError = useServerChatStore((state) => state.clearError);
  const retryLast = useServerChatStore((state) => state.retryLast);
  const sending = useServerChatStore((state) => state.sending);
  const send = useServerChatStore((state) => state.send);
  const scrollRef = useRef<HTMLDivElement>(null);
  const empty = items.length === 0;

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const focused = element.querySelector<HTMLElement>('[data-task-focused="true"]');
    if (focused) {
      focused.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
    element.scrollTop = element.scrollHeight;
  }, [items, thinking, error, focusedJobId]);

  return (
    <div ref={scrollRef} role="log" aria-live="polite" aria-label="AI 工作室消息与创作结果" className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      {favoriteCount > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-border bg-bg-2/60 px-2 py-1.5">
          <div className="flex items-center gap-1 text-[11px] text-fg-muted">
            <Star size={11} className="text-amber-400" fill="currentColor" aria-hidden />
            <span>已收藏 {favoriteCount} 个成片</span>
          </div>
          <button
            type="button"
            aria-pressed={onlyFavorites}
            onClick={() => setOnlyFavorites((value) => !value)}
            className={`rounded-md px-2 py-1 text-[10px] font-medium transition-colors ${
              onlyFavorites
                ? "bg-accent text-accent-fg"
                : "border border-border bg-bg-1 text-fg-muted hover:text-fg"
            }`}
          >
            只看收藏
          </button>
        </div>
      )}
      {empty && (
        <div className="flex min-h-full flex-col items-center justify-center px-3 text-center">
          <div className="grid h-11 w-11 place-items-center rounded-xl bg-accent-soft text-accent"><Sparkles size={20} aria-hidden /></div>
          <h2 className="mt-3 text-[13px] font-semibold text-fg">从一句话开始拍一部片子</h2>
          <p className="mt-1 max-w-64 text-[11px] leading-relaxed text-fg-muted">服务器会先给分镜大纲，确认后用 AI 摄影与电影运镜生成写实成片，并配上解说旁白。</p>
          <div className="mt-4 w-full space-y-1.5">
            {SUGGESTIONS.map((suggestion) => <Button key={suggestion} label={suggestion} variant="ghost" size="sm" onClick={() => void send(suggestion)} className="h-auto w-full whitespace-normal border border-border px-2.5 py-2 text-left text-[11px] leading-relaxed" />)}
          </div>
        </div>
      )}
      {!empty && threadItems.length === 0 && (
        <div className="flex flex-col items-center justify-center py-10 text-center">
          <Star size={20} className="text-amber-400" fill="currentColor" aria-hidden />
          <div className="mt-2 text-[12px] font-medium text-fg">没有已收藏的成片</div>
          <p className="mt-1 text-[10px] text-fg-muted">在成片卡片右上角点击星标即可收藏。</p>
          <Button label="查看全部" size="sm" variant="ghost" onClick={() => setOnlyFavorites(false)} className="mt-2 border border-border" />
        </div>
      )}
      {threadItems.map((item) => {
        if (item.kind === "message") {
          const message = item.message;
          if (!message.content) return null;
          return (
            <div key={message.id} className={`flex gap-2 ${message.role === "user" ? "justify-end" : "justify-start"}`}>
              {message.role === "assistant" && <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent-soft text-accent"><Bot size={13} aria-hidden /></span>}
              <div className={`max-w-[88%] whitespace-pre-wrap rounded-lg px-2.5 py-2 text-[11px] leading-relaxed ${message.role === "user" ? "bg-accent text-accent-fg" : "border border-border bg-bg-2 text-fg-2"}`}>{message.content}</div>
            </div>
          );
        }
        if (item.kind === "plan") {
          return <StoryboardPlanCard key={item.artifact.id} artifact={item.artifact} />;
        }
        const job = item.job;
        const focused = job.id === focusedJobId;
        return (
          <div
            key={job.id}
            id={`videogen-task-${encodeURIComponent(job.id)}`}
            data-task-focused={focused ? "true" : undefined}
            className={focused ? "rounded-lg ring-2 ring-accent ring-offset-2 ring-offset-bg-1" : undefined}
          >
            {job.state === "done" && job.videoUrl
              ? <RenderedVideoCard job={job} />
              : <RenderJobChip job={job} focusedSceneIndex={focused ? focusedSceneIndex : undefined} />}
          </div>
        );
      })}
      {thinking && <div className="flex items-center gap-2 text-[11px] text-fg-muted"><span className="h-3 w-3 animate-spin rounded-full border border-accent border-r-transparent" />{thinking}</div>}
      {error && (
        <div role="alert" className="rounded-lg border border-status-error/30 bg-status-error/10 p-3">
          <div className="flex items-start gap-2">
            <AlertCircle size={15} className="mt-0.5 shrink-0 text-status-error" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium text-status-error">{error.status === 401 ? "服务器未配置模型密钥(401)" : "AI 工作室暂时不可用"}</div>
              <p className="mt-1 break-words text-[10px] leading-relaxed text-fg-muted">{error.message}</p>
            </div>
            <IconButton label="关闭错误" icon={<X size={12} aria-hidden />} size="sm" variant="ghost" onClick={clearError} />
          </div>
          <div className="mt-2 flex justify-end gap-2">
            <Button label="重试" size="sm" variant="secondary" isDisabled={sending} onClick={() => void retryLast()} icon={<RefreshCw size={12} aria-hidden />} />
          </div>
        </div>
      )}
    </div>
  );
}
