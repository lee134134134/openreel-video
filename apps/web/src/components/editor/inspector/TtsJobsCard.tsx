import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Loader2, RefreshCw, Square, Volume2 } from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftCard as Card } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { getTtsJobSegments, type TtsJobSegments } from "../../../services/server-ai/tts";
import type { TtsJobSummary } from "./hooks/useTtsJobs";

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return m > 0 ? `${m}分${String(s).padStart(2, "0")}秒` : `${s}秒`;
}

const STATUS_LABEL: Record<TtsJobSummary["status"], string> = {
  queued: "排队中",
  running: "配音进行中",
  done: "已完成",
  failed: "失败",
  cancelled: "已中断",
};

/**
 * Background TTS job list. Rendered from the server's job registry, so a job
 * started before a project restore / panel remount is visible with its real
 * progress instead of only "a TTS task is running" somewhere.
 */
export const TtsJobsCard: React.FC<{
  jobs: TtsJobSummary[];
  onLoad: (job: TtsJobSummary) => Promise<void>;
  onRetry: (job: TtsJobSummary) => Promise<void>;
  onRetryFromSegment?: (job: TtsJobSummary, fromPosition: number) => Promise<void>;
  onCancel: (job: TtsJobSummary) => Promise<void>;
}> = ({ jobs, onLoad, onRetry, onRetryFromSegment, onCancel }) => {
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [segmentsByJob, setSegmentsByJob] = useState<Record<string, TtsJobSegments>>({});
  const jobsKey = useMemo(
    () => jobs.map((job) => `${job.id}:${job.status}:${job.updatedAt}:${job.chunkDone ?? 0}`).join("|"),
    [jobs],
  );

  useEffect(() => {
    let cancelled = false;
    const visible = jobs.slice(0, 8);
    void Promise.allSettled(
      visible.map(async (job) => ({
        id: job.id,
        data: await getTtsJobSegments(job.id),
      })),
    ).then((results) => {
      if (cancelled) return;
      setSegmentsByJob((current) => {
        const next = { ...current };
        for (const result of results) {
          if (result.status === "fulfilled" && result.value.data) {
            next[result.value.id] = result.value.data;
          }
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
    // jobsKey captures status/progress changes without depending on array identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobsKey]);

  if (jobs.length === 0) return null;

  const handleLoad = async (job: TtsJobSummary): Promise<void> => {
    setLoadingId(job.id);
    setLoadError(null);
    try {
      await onLoad(job);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "载入配音失败");
    } finally {
      setLoadingId(null);
    }
  };

  const handleRetry = async (job: TtsJobSummary, fromPosition?: number): Promise<void> => {
    setLoadingId(job.id);
    setLoadError(null);
    try {
      if (fromPosition !== undefined && onRetryFromSegment) await onRetryFromSegment(job, fromPosition);
      else await onRetry(job);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "重试失败");
    } finally {
      setLoadingId(null);
    }
  };

  const handleCancel = async (job: TtsJobSummary): Promise<void> => {
    setLoadingId(job.id);
    setLoadError(null);
    try {
      await onCancel(job);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "中断失败");
    } finally {
      setLoadingId(null);
    }
  };

  return (
    <Card variant="default" padding={2} className="space-y-2 border border-border/70">
      <div className="flex items-center justify-between">
        <Text type="supporting" weight="medium" className="text-[10px]">
          后台配音任务
        </Text>
        {jobs.some((job) => job.status === "running" || job.status === "queued") && (
          <Text type="supporting" className="text-[9px] text-amber-400">
            切换页签或恢复项目后仍会继续
          </Text>
        )}
      </div>

      {jobs.map((job) => {
        const percent = Math.max(0, Math.min(100, Math.round(job.progress * 100)));
        const active = job.status === "running" || job.status === "queued";
        const failed = job.status === "failed";
        const cancelled = job.status === "cancelled";
        const done = job.status === "done";
        const segments = segmentsByJob[job.id];
        const failedSegments = (segments?.segments ?? []).filter((segment) => segment.status === "failed");
        const doneSegments = (segments?.segments ?? []).filter((segment) => segment.status === "done");
        const cacheHits = doneSegments.filter((segment) => segment.source === "cache").length;
        return (
          <div key={job.id} className="space-y-1 rounded-md border border-border/60 bg-background-tertiary p-2">
            <div className="flex items-center gap-1.5">
              {failed || cancelled ? (
                <AlertTriangle size={12} className={`shrink-0 ${cancelled ? "text-amber-400" : "text-red-400"}`} aria-hidden />
              ) : done ? (
                <Check size={12} className="shrink-0 text-green-400" aria-hidden />
              ) : (
                <Loader2 size={12} className="shrink-0 animate-spin text-primary" aria-hidden />
              )}
              <Text type="supporting" className={`min-w-0 flex-1 truncate text-[10px] ${failed ? "text-red-400" : cancelled ? "text-amber-400" : "text-fg"}`}>
                {STATUS_LABEL[job.status]}
                {job.chunkDone !== undefined && job.chunkTotal ? ` · 第 ${job.chunkDone}/${job.chunkTotal} 段` : ""}
              </Text>
              {active && (
                <Text type="supporting" className="shrink-0 text-[10px] tabular-nums text-fg-2">
                  {job.status === "running" ? `${percent}%` : "…"}
                </Text>
              )}
            </div>

            {active && (
              <div className="h-1.5 overflow-hidden rounded-full bg-bg-3" aria-label={`配音进度 ${percent}%`}>
                <div
                  className={`h-full rounded-full bg-accent transition-[width] ${percent === 0 ? "w-1/4 animate-pulse" : ""}`}
                  style={percent > 0 ? { width: `${percent}%` } : undefined}
                />
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <Text type="supporting" color="secondary" className="min-w-0 truncate text-[9px]">
                {job.chars.toLocaleString()} 字 · 已用 {formatDuration(job.elapsedSec)}
                {job.status === "running" && job.etaSec ? ` · 预计剩余 ${formatDuration(job.etaSec)}` : ""}
                {job.durationSec ? ` · 成片 ${formatDuration(job.durationSec)}` : ""}
                {job.attempts ? ` · 尝试 ${job.attempts}` : ""}
                {job.lastEndpoint ? ` · 命中 ${job.lastEndpoint.replace(/^https?:\/\//, "")}` : job.endpoints?.length ? ` · ${job.endpoints.map((e) => e.replace(/^https?:\/\//, "")).join(" / ")}` : ""}
              </Text>
              {done && job.url && (
                <Button
                  label={loadingId === job.id ? "载入中…" : "载入结果"}
                  icon={<Volume2 size={11} aria-hidden />}
                  variant="secondary"
                  size="sm"
                  isLoading={loadingId === job.id}
                  onClick={() => void handleLoad(job)}
                  className="shrink-0 text-[9px]"
                />
              )}
              {active && job.cancellable && (
                <Button
                  label={loadingId === job.id ? "中断中…" : "中断"}
                  icon={<Square size={11} aria-hidden />}
                  variant="secondary"
                  size="sm"
                  isLoading={loadingId === job.id}
                  onClick={() => void handleCancel(job)}
                  className="shrink-0 text-[9px]"
                />
              )}
              {(failed || cancelled) && job.retryable && (
                <Button
                  label={
                    loadingId === job.id
                      ? "续跑中…"
                      : failedSegments.length > 0
                        ? "从失败分段重试"
                        : cancelled ? "继续" : "重试"
                  }
                  icon={<RefreshCw size={11} aria-hidden />}
                  variant="secondary"
                  size="sm"
                  isLoading={loadingId === job.id}
                  onClick={() => void handleRetry(job, failedSegments[0]?.position)}
                  className="shrink-0 text-[9px]"
                />
              )}
            </div>

            {segments && segments.summary.total > 0 && (
              <Text type="supporting" color="secondary" className="block text-[9px]">
                分段 {doneSegments.length}/{segments.summary.total}
                {doneSegments.length > 0 ? ` · 缓存命中 ${cacheHits} 段` : ""}
                {segments.summary.failed > 0 ? ` · 失败 ${segments.summary.failed} 段` : ""}
              </Text>
            )}
            {failedSegments.slice(0, 2).map((segment) => (
              <Text key={segment.key} type="supporting" className="block break-words text-[9px] text-red-400">
                第 {segment.position + 1} 段失败：{segment.error || "未知原因"}
              </Text>
            ))}
            {(job.warnings ?? []).length > 0 && (
              <Text type="supporting" className="block break-words text-[9px] text-amber-400">
                文本完整性提示：{(job.warnings ?? []).join("；")}
              </Text>
            )}
            {failed && job.error && (
              <Text type="supporting" className="block break-words text-[9px] text-red-400">
                {job.error}
              </Text>
            )}
            {cancelled && (
              <Text type="supporting" className="block break-words text-[9px] text-amber-400">
                已中断：已完成的分段已缓存，点「继续」从断点接着跑，不会从头生成。
              </Text>
            )}
            {job.status === "queued" && job.error && (
              <Text type="supporting" className="block break-words text-[9px] text-amber-400">
                自动续跑：{job.error}
              </Text>
            )}
            {(failed || cancelled) && !job.retryable && (
              <Text type="supporting" color="secondary" className="block text-[9px]">
                原始文本未保留，无法一键继续：请把文本重新粘贴到上方输入框再生成（已合成的分段会自动复用缓存）。
              </Text>
            )}
          </div>
        );
      })}

      {loadError && (
        <Text type="supporting" className="block text-[9px] text-red-400">
          {loadError}
        </Text>
      )}
    </Card>
  );
};

export default TtsJobsCard;
