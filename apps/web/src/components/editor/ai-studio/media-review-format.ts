import type { MediaReviewItemDTO, MediaReviewItemStatus, MediaReviewTargetType } from "@openreel/plugin-sdk";

export const VIDEO_REVIEW_CATEGORIES = [
  "文不对画",
  "画面崩坏",
  "换脸/不一致",
  "口型不同步",
  "文字/水印",
  "卡顿/黑帧",
  "声音/杂音",
  "其他",
] as const;

export const AUDIO_REVIEW_CATEGORIES = [
  "错读/多音字",
  "漏读/截断",
  "声音不对/变声",
  "停顿/语速",
  "杂音/爆音",
  "情绪不符",
  "其他",
] as const;

export const REVIEW_STATUS_LABEL: Record<MediaReviewItemStatus, string> = {
  open: "待修改",
  fixed: "已改待复核",
  verified: "复核通过",
};

export function formatReviewTimecode(seconds: number, targetType: MediaReviewTargetType): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const frac = safe - Math.floor(safe);
  if (targetType === "video") {
    const ms = Math.round(frac * 1000);
    const carry = ms === 1000 ? 1 : 0;
    const adjSecs = secs + carry;
    const finalMins = mins + Math.floor(adjSecs / 60);
    const finalSecs = adjSecs % 60;
    const finalMs = carry ? 0 : ms;
    return `${String(finalMins).padStart(2, "0")}:${String(finalSecs).padStart(2, "0")}.${String(finalMs).padStart(3, "0")}`;
  }
  const centi = Math.round(frac * 100);
  const carry = centi === 100 ? 1 : 0;
  const adjSecs = secs + carry;
  const finalMins = mins + Math.floor(adjSecs / 60);
  const finalSecs = adjSecs % 60;
  const finalCenti = carry ? 0 : centi;
  return `${String(finalMins).padStart(2, "0")}:${String(finalSecs).padStart(2, "0")}.${String(finalCenti).padStart(2, "0")}`;
}

export function formatReviewPositionBadge(
  item: Pick<MediaReviewItemDTO, "targetType" | "timeSec" | "endSec" | "frame" | "fps" | "segmentIndex">,
  fpsFallback?: number,
): string {
  const parts: string[] = [];
  const start = formatReviewTimecode(item.timeSec, item.targetType);
  if (item.endSec !== undefined && item.endSec > item.timeSec + 0.05) {
    parts.push(`${start}–${formatReviewTimecode(item.endSec, item.targetType)}`);
  } else {
    parts.push(start);
  }
  if (item.targetType === "video") {
    const fps = item.fps ?? fpsFallback;
    const frame = item.frame ?? (fps ? Math.round(item.timeSec * fps) : undefined);
    if (frame !== undefined) parts.push(`第 ${frame} 帧`);
  }
  if (item.segmentIndex !== undefined) {
    parts.push(item.targetType === "video" ? `第 ${item.segmentIndex + 1} 镜` : `第 ${item.segmentIndex + 1} 句`);
  }
  return parts.join(" | ");
}

export interface ReviewExportOptions {
  targetType: MediaReviewTargetType;
  targetId: string;
  title?: string;
  round: number;
  fps?: number;
  metaSummary?: string;
  items: MediaReviewItemDTO[];
  /** Default true: only include items not yet marked verified. */
  onlyUnresolved?: boolean;
}

/** Format logged review items into a clear brief ready to paste into the project / AI Studio. */
export function formatReviewExportText(options: ReviewExportOptions): string {
  const { targetType, targetId, title, round, fps, metaSummary, items, onlyUnresolved = true } = options;
  const filtered = onlyUnresolved ? items.filter((item) => item.status !== "verified") : items;
  const sorted = [...filtered].sort((a, b) => a.timeSec - b.timeSec || a.round - b.round);
  const label = targetType === "video" ? "视频审片" : "音频审核";
  const idLabel = targetType === "video" ? "job" : "audio";
  const headerLines = [
    `【${label}二次修改清单】`,
    `对象：${title || targetId}（${idLabel}: ${targetId}）`,
    `审片轮次：第 ${round} 轮${metaSummary ? `（${metaSummary}）` : ""}`,
    `问题数量：${sorted.length} 处（待修改 ${sorted.filter((i) => i.status === "open").length} · 待复核 ${sorted.filter((i) => i.status === "fixed").length}）`,
  ];
  if (sorted.length === 0) {
    return `${headerLines.join("\n")}\n\n当前没有待修改问题，可进入通过/发布流程。`;
  }
  const lines = sorted.map((item, idx) => {
    const pos = formatReviewPositionBadge(item, fps);
    const statusTag = item.status === "fixed" ? " [待复核]" : item.status === "verified" ? " [已通过]" : "";
    const first = `${idx + 1}. [${pos}] 【${item.category}】${item.note}${statusTag}`;
    if (!item.contextText) return first;
    const ctxLabel = targetType === "video" ? "对应旁白" : "对应文本";
    return `${first}\n   ${ctxLabel}：${item.contextText}`;
  });
  const closing = targetType === "video"
    ? "请按以上帧号/时间点进行二次修改（优先重生成对应镜头、调整提示词或修复画面），完成后通知我重新审片。"
    : "请按以上秒数/句子进行二次修改（调整读音表、采样/情绪参数或重合成对应分段），完成后通知我重新审核音频。";
  return `${headerLines.join("\n")}\n\n问题明细：\n${lines.join("\n")}\n\n${closing}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}
