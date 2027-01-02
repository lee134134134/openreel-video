import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import { CheckCircle2, ClipboardCopy, Flag, Plus, RefreshCw, Sparkles, Trash2 } from "@/icons/lucide-compat";
import type { MediaReviewItemDTO, MediaReviewItemStatus, MediaReviewTargetType } from "@openreel/plugin-sdk";
import {
  createMediaReviewItem,
  deleteMediaReviewItem,
  listMediaReviewItems,
  markAllReviewItemsFixed,
  updateMediaReviewItem,
} from "../../../services/server-ai/review";
import { toast } from "../../../stores/notification-store";
import {
  AUDIO_REVIEW_CATEGORIES,
  REVIEW_STATUS_LABEL,
  VIDEO_REVIEW_CATEGORIES,
  copyTextToClipboard,
  formatReviewExportText,
  formatReviewPositionBadge,
  formatReviewTimecode,
} from "./media-review-format";

export interface MediaReviewContext {
  segmentIndex?: number;
  contextText?: string;
}

export interface MediaReviewPanelProps {
  targetType: MediaReviewTargetType;
  targetId: string;
  title?: string;
  fps?: number;
  metaSummary?: string;
  currentTimeSec: number;
  durationSec?: number;
  getCurrentTime: () => number;
  seekTo: (timeSec: number) => void;
  pause?: () => void;
  resolveContext?: (timeSec: number) => MediaReviewContext;
  onSendToAi?: (exportText: string) => void;
  onCountsChange?: (counts: { total: number; open: number; fixed: number; verified: number }) => void;
}

const NEXT_STATUS: Record<MediaReviewItemStatus, MediaReviewItemStatus> = {
  open: "fixed",
  fixed: "verified",
  verified: "open",
};

const STATUS_STYLE: Record<MediaReviewItemStatus, string> = {
  open: "border-status-error/35 bg-status-error/10 text-status-error dark:text-status-error",
  fixed: "border-primary/35 bg-primary/10 text-primary dark:text-primary",
  verified: "border-status-success/35 bg-status-success/10 text-status-success dark:text-status-success",
};

type FilterMode = "unresolved" | "currentRound" | "all";

export function MediaReviewPanel({
  targetType,
  targetId,
  title,
  fps,
  metaSummary,
  currentTimeSec,
  durationSec = 0,
  getCurrentTime,
  seekTo,
  pause,
  resolveContext,
  onSendToAi,
  onCountsChange,
}: MediaReviewPanelProps): JSX.Element {
  const categories = targetType === "video" ? VIDEO_REVIEW_CATEGORIES : AUDIO_REVIEW_CATEGORIES;
  const [items, setItems] = useState<MediaReviewItemDTO[]>([]);
  const [round, setRound] = useState(1);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<FilterMode>("all");
  const [category, setCategory] = useState<string>(categories[0]);
  const [note, setNote] = useState("");
  const [capturedTime, setCapturedTime] = useState<number | null>(null);
  const [capturedEndTime, setCapturedEndTime] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const counts = useMemo(
    () => ({
      total: items.length,
      open: items.filter((item) => item.status === "open").length,
      fixed: items.filter((item) => item.status === "fixed").length,
      verified: items.filter((item) => item.status === "verified").length,
    }),
    [items],
  );

  useEffect(() => {
    onCountsChange?.(counts);
  }, [counts, onCountsChange]);

  const reload = useCallback(async () => {
    if (!targetId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await listMediaReviewItems(targetType, targetId);
      setItems(data.items ?? []);
      setRound((prev) => Math.max(prev, data.currentRound || 1));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "加载审核记录失败");
    } finally {
      setLoading(false);
    }
  }, [targetType, targetId]);

  useEffect(() => {
    setRound(1);
    setCapturedTime(null);
    setCapturedEndTime(null);
    void reload();
  }, [reload]);

  const activeTime = capturedTime ?? currentTimeSec;
  const activeContext = useMemo(
    () => resolveContext?.(activeTime) ?? {},
    [resolveContext, activeTime],
  );

  const visibleItems = useMemo(() => {
    const base =
      filter === "unresolved"
        ? items.filter((item) => item.status !== "verified")
        : filter === "currentRound"
          ? items.filter((item) => item.round === round)
          : items;
    return [...base].sort((a, b) => a.timeSec - b.timeSec || b.round - a.round);
  }, [items, filter, round]);

  const handleCaptureNow = (): void => {
    pause?.();
    const now = Math.max(0, getCurrentTime());
    setCapturedTime(now);
    setCapturedEndTime(null);
  };

  const handleCaptureEnd = (): void => {
    pause?.();
    const now = Math.max(0, getCurrentTime());
    if (capturedTime === null) {
      setCapturedTime(now);
      return;
    }
    if (now > capturedTime + 0.05) {
      setCapturedEndTime(now);
    } else {
      setCapturedEndTime(null);
      setCapturedTime(now);
    }
  };

  const handleStep = (deltaSec: number): void => {
    const raw = Math.max(0, getCurrentTime() + deltaSec);
    const next = durationSec > 0 ? Math.min(durationSec, raw) : raw;
    seekTo(next);
    if (capturedTime !== null) setCapturedTime(next);
  };

  const handleAdd = async (): Promise<void> => {
    const trimmed = note.trim();
    if (!trimmed) {
      toast.warning("请填写问题描述", targetType === "video" ? "例如：人物手部畸形 / 画面与旁白不符" : "例如：“一行代码”读成了 xíng / 结尾有杂音");
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      const timeSec = Math.max(0, capturedTime ?? getCurrentTime());
      const endSec = capturedEndTime !== null && capturedEndTime > timeSec + 0.05 ? capturedEndTime : undefined;
      const ctx = resolveContext?.(timeSec) ?? {};
      const frame = targetType === "video" && fps ? Math.max(0, Math.round(timeSec * fps)) : undefined;
      const created = await createMediaReviewItem({
        targetType,
        targetId,
        round,
        timeSec,
        endSec,
        frame,
        fps: targetType === "video" ? fps : undefined,
        segmentIndex: ctx.segmentIndex,
        contextText: ctx.contextText,
        category,
        note: trimmed,
      });
      setItems((prev) => [...prev, created]);
      setNote("");
      setCapturedTime(null);
      setCapturedEndTime(null);
      toast.success(
        targetType === "video" ? "已记录问题帧" : "已记录问题秒点",
        formatReviewPositionBadge(created, fps),
      );
    } catch (error) {
      toast.error("记录失败", error instanceof Error ? error.message : "请确认服务端已启动");
    } finally {
      setSaving(false);
    }
  };

  const handleCycleStatus = async (item: MediaReviewItemDTO): Promise<void> => {
    const nextStatus = NEXT_STATUS[item.status];
    try {
      const updated = await updateMediaReviewItem(item.id, { status: nextStatus });
      setItems((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
    } catch (error) {
      toast.error("状态更新失败", error instanceof Error ? error.message : undefined);
    }
  };

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await deleteMediaReviewItem(id);
      setItems((prev) => prev.filter((row) => row.id !== id));
    } catch (error) {
      toast.error("删除失败", error instanceof Error ? error.message : undefined);
    }
  };

  const handleCopyAll = async (): Promise<void> => {
    const text = formatReviewExportText({
      targetType,
      targetId,
      title,
      round,
      fps,
      metaSummary,
      items,
      onlyUnresolved: true,
    });
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      toast.success("已一键复制修改清单", "可直接粘贴到项目对话或发送给 AI 二次修改");
    } else {
      toast.error("复制失败", "请检查浏览器剪贴板权限");
    }
  };

  const handleSendToAi = (): void => {
    const text = formatReviewExportText({
      targetType,
      targetId,
      title,
      round,
      fps,
      metaSummary,
      items,
      onlyUnresolved: true,
    });
    onSendToAi?.(text);
  };

  const handleStartRereview = async (): Promise<void> => {
    try {
      if (counts.open > 0) {
        const res = await markAllReviewItemsFixed({ targetType, targetId });
        if (res.updated > 0) {
          setItems((prev) => prev.map((row) => (row.status === "open" ? { ...row, status: "fixed" } : row)));
        }
      }
      setRound((prev) => prev + 1);
      setCapturedTime(null);
      setCapturedEndTime(null);
      toast.success(
        `已进入第 ${round + 1} 轮复审`,
        counts.open > 0 ? `已将上一轮 ${counts.open} 条待修改标为「已改待复核」，请逐条点击时间点核验。` : "修改后的内容已就绪，可继续记录新问题。",
      );
    } catch (error) {
      toast.error("切换复审轮次失败", error instanceof Error ? error.message : undefined);
    }
  };

  const currentFrame = targetType === "video" && fps ? Math.max(0, Math.round(activeTime * fps)) : undefined;
  const stepUnit = targetType === "video" ? 1 / (fps && fps > 0 ? fps : 24) : 2;
  const stepLabel = targetType === "video" ? "1帧" : "2s";
  const unresolvedCount = counts.open + counts.fixed;

  return (
    <div
      className="mt-2 space-y-2 rounded-md border border-border bg-bg-1 p-2"
      aria-label={targetType === "video" ? "逐帧视频审核记录" : "逐秒音频审核记录"}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold text-fg">
          <Flag size={11} className="text-primary" aria-hidden />
          <span>{targetType === "video" ? "视频问题帧记录" : "音频问题秒点记录"}</span>
          <span className="rounded bg-bg-2 px-1.5 py-0.5 text-[9px] font-normal text-fg-muted">第 {round} 轮</span>
        </div>
        <div className="flex items-center gap-1.5 text-[9px] tabular-nums text-fg-muted">
          <span className="text-status-error dark:text-status-error">待改 {counts.open}</span>
          <span className="text-primary dark:text-primary">待复核 {counts.fixed}</span>
          <span className="text-status-success dark:text-status-success">通过 {counts.verified}</span>
          <button
            type="button"
            title="刷新记录"
            aria-label="刷新审核记录"
            onClick={() => void reload()}
            className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
          >
            <RefreshCw size={10} className={loading ? "animate-spin" : ""} aria-hidden />
          </button>
        </div>
      </div>

      {/* Playhead capture row */}
      <div className="space-y-1.5 rounded border border-border/70 bg-bg-2 p-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <div className="min-w-0 text-[10px] tabular-nums text-fg">
            <span className="font-semibold">
              {capturedTime !== null ? "已锁定 " : "当前 "}
              {formatReviewTimecode(activeTime, targetType)}
            </span>
            {capturedEndTime !== null ? (
              <span className="text-fg-muted">–{formatReviewTimecode(capturedEndTime, targetType)}</span>
            ) : null}
            {currentFrame !== undefined ? (
              <span className="ml-1 text-fg-muted">· 第 {currentFrame} 帧</span>
            ) : null}
            {activeContext.segmentIndex !== undefined ? (
              <span className="ml-1 text-primary dark:text-primary">
                · {targetType === "video" ? `第 ${activeContext.segmentIndex + 1} 镜` : `第 ${activeContext.segmentIndex + 1} 句`}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => handleStep(-stepUnit)}
              className="rounded border border-border px-1.5 py-0.5 text-[9px] text-fg-2 hover:bg-hover"
            >
              -{stepLabel}
            </button>
            <button
              type="button"
              onClick={() => handleStep(stepUnit)}
              className="rounded border border-border px-1.5 py-0.5 text-[9px] text-fg-2 hover:bg-hover"
            >
              +{stepLabel}
            </button>
            <button
              type="button"
              onClick={handleCaptureNow}
              className="rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[9px] font-medium text-primary hover:bg-primary/20 dark:text-primary"
            >
              {targetType === "video" ? "锁定当前帧" : "锁定当前秒"}
            </button>
            {capturedTime !== null ? (
              <button
                type="button"
                onClick={handleCaptureEnd}
                className="rounded border border-border px-1.5 py-0.5 text-[9px] text-fg-muted hover:bg-hover"
                title="把当前播放位置设为问题区间终点"
              >
                设终点
              </button>
            ) : null}
          </div>
        </div>

        {activeContext.contextText ? (
          <div className="truncate text-[9px] text-fg-muted" title={activeContext.contextText}>
            {targetType === "video" ? "旁白：" : "文本："}
            {activeContext.contextText}
          </div>
        ) : null}

        <div className="flex flex-wrap gap-1" role="group" aria-label="问题分类">
          {categories.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                aria-pressed={active}
                onClick={() => setCategory(cat)}
                className={`rounded px-1.5 py-0.5 text-[9px] transition-colors ${
                  active
                    ? "bg-accent text-white"
                    : "border border-border bg-bg-1 text-fg-muted hover:text-fg"
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1">
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleAdd();
              }
            }}
            placeholder={
              targetType === "video"
                ? "描述这一帧的问题（按回车快速记录）…"
                : "描述这一秒的声音/读音问题（按回车快速记录）…"
            }
            aria-label={targetType === "video" ? "问题帧说明" : "问题秒点说明"}
            className="min-w-0 flex-1 rounded border border-border bg-bg-1 px-2 py-1 text-[10px] text-fg outline-none placeholder:text-fg-muted focus:border-accent"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleAdd()}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-accent px-2 py-1 text-[10px] font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            <Plus size={11} aria-hidden />
            {saving ? "记录中…" : "记录"}
          </button>
        </div>
      </div>

      {/* Action bar: copy all / send to AI / re-review round */}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="flex items-center gap-1">
          {(
            [
              ["all", `全部(${counts.total})`],
              ["unresolved", `未通过(${unresolvedCount})`],
              ["currentRound", `第${round}轮`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`rounded px-1.5 py-0.5 text-[9px] ${
                filter === key
                  ? "bg-bg-3 font-medium text-fg"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            disabled={items.length === 0}
            onClick={() => void handleCopyAll()}
            className="inline-flex items-center gap-1 rounded border border-accent/40 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {copied ? <CheckCircle2 size={10} aria-hidden /> : <ClipboardCopy size={10} aria-hidden />}
            {copied ? "已复制清单" : "一键复制全部问题"}
          </button>
          {onSendToAi ? (
            <button
              type="button"
              disabled={unresolvedCount === 0}
              onClick={handleSendToAi}
              className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10px] text-primary hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-40 dark:text-primary"
            >
              <Sparkles size={10} aria-hidden />
              发给 AI 修改
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleStartRereview()}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] text-fg-2 hover:bg-hover"
            title="将本轮待修改项标为「已改待复核」并进入下一轮复审"
          >
            <RefreshCw size={10} aria-hidden />
            重新审{targetType === "video" ? "片" : "核"}（第 {round + 1} 轮）
          </button>
        </div>
      </div>

      {loadError ? (
        <div className="rounded border border-status-error/30 bg-status-error/10 px-2 py-1 text-[9px] text-status-error dark:text-status-error">
          {loadError}
        </div>
      ) : null}

      {/* Logged items */}
      {visibleItems.length === 0 ? (
        <div className="py-1.5 text-center text-[9px] text-fg-muted">
          {loading
            ? "正在读取审核记录…"
            : items.length === 0
              ? targetType === "video"
                ? "暂未记录问题帧；播放到有问题画面暂停后点击「记录」即可。"
                : "暂未记录问题秒点；播放到读音/声音有问题处点击「记录」即可。"
              : "当前筛选下没有记录。"}
        </div>
      ) : (
        <ul className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
          {visibleItems.map((item) => (
            <li
              key={item.id}
              className="flex items-start gap-1.5 rounded border border-border/70 bg-bg-2 px-1.5 py-1 text-[10px]"
            >
              <button
                type="button"
                onClick={() => seekTo(item.timeSec)}
                title="跳转到该时间点"
                className="shrink-0 rounded bg-bg-3 px-1 py-0.5 text-[9px] font-medium tabular-nums text-fg hover:bg-accent/20 hover:text-accent"
              >
                {formatReviewPositionBadge(item, fps)}
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="rounded bg-bg-1 px-1 text-[9px] text-fg-2">【{item.category}】</span>
                  <span className="text-[9px] text-fg-muted">R{item.round}</span>
                  <span className="break-words text-fg">{item.note}</span>
                </div>
                {item.contextText ? (
                  <div className="mt-0.5 truncate text-[9px] text-fg-muted" title={item.contextText}>
                    {item.contextText}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => void handleCycleStatus(item)}
                title="点击切换状态：待修改 → 已改待复核 → 复核通过"
                className={`shrink-0 rounded border px-1 py-0.5 text-[9px] ${STATUS_STYLE[item.status]}`}
              >
                {REVIEW_STATUS_LABEL[item.status]}
              </button>
              <button
                type="button"
                onClick={() => void handleDelete(item.id)}
                aria-label="删除此条记录"
                className="shrink-0 rounded p-0.5 text-fg-muted hover:bg-status-error/10 hover:text-status-error"
              >
                <Trash2 size={10} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
