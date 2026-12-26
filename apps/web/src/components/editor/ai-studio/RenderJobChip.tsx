import type { JSX } from "react";
import { AlertCircle, LoaderCircle, RefreshCw, X } from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import type { VideogenJobDTO } from "@openreel/plugin-sdk";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";

const STAGES: Record<string, string> = {
  preparing: "生成镜头",
  prepare: "生成镜头",
  assets: "生成镜头",
  subtitles: "字幕",
  subtitle: "字幕",
  audio: "配音",
  tts: "配音",
  encoding: "合成成片",
  encode: "合成成片",
  composing: "合成成片",
  packaging: "封装成片",
  muxing: "封装成片",
  queued: "排队中",
  draft: "生成镜头",
  running: "生成镜头",
};

export function RenderJobChip({ job }: { job: VideogenJobDTO }): JSX.Element {
  const retryJob = useVideogenJobsStore((state) => state.retryJob);
  const cancelJob = useVideogenJobsStore((state) => state.cancelJob);
  const dismissJob = useVideogenJobsStore((state) => state.dismissJob);
  const streamError = useVideogenJobsStore((state) => state.errors[job.id]);
  const cancelled = job.state === "cancelled";
  const failed = job.state === "failed" || cancelled;
  const running = job.state === "queued" || job.state === "running";
  const percent = Math.max(0, Math.min(100, Math.round(job.progress <= 1 ? job.progress * 100 : job.progress)));
  const stage = STAGES[job.stage ?? job.state] ?? job.stage ?? "生成镜头";
  const elapsed = Math.max(0, Date.now() - new Date(job.createdAt).getTime()) / 1000;
  const remaining = percent >= 5 && percent < 100 ? Math.round(elapsed * (100 - percent) / percent) : null;

  return (
    <div className={`rounded-lg border p-3 ${failed ? "border-status-error/35 bg-status-error/10" : "border-border bg-bg-2"}`} role="status">
      <div className="flex items-center gap-2">
        {failed ? <AlertCircle size={15} className="shrink-0 text-status-error" aria-hidden /> : <LoaderCircle size={15} className="shrink-0 animate-spin text-accent" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-medium text-fg">{job.plan?.options?.title ?? `RunReel Video ${job.id.slice(0, 8)}`}</div>
          <div className={`mt-0.5 text-[10px] ${failed ? "text-status-error" : "text-fg-muted"}`}>
            {failed
              ? `${cancelled ? "已中断（可继续）" : "生成失败"} · ${stage}`
              : `${stage} · ${percent}% · 已用 ${formatEta(Math.round(elapsed))}${remaining !== null ? ` · 预计剩余 ${formatEta(remaining)}` : ""}`}
          </div>
        </div>
        {!failed && <span className="text-[11px] tabular-nums text-fg-2">{percent}%</span>}
      </div>
      {!failed && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-3" aria-label={`生成进度 ${percent}%`}>
          <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      )}
      {!failed && <p className="mt-1.5 text-[10px] text-fg-muted">生成中可中断；中断后会保留已完成镜头/分段，可点“继续生成”从断点恢复。</p>}
      {failed && <p className="mt-2 break-words text-[10px] leading-relaxed text-status-error">{job.error || streamError || "服务器未返回错误详情"}</p>}
      {!failed && streamError && <p className="mt-2 text-[10px] text-status-warning">{streamError}，正在等待重连。</p>}
      {running && (
        <div className="mt-2 flex justify-end gap-2">
          <Button label="中断生成" size="sm" variant="secondary" onClick={() => void cancelJob(job.id)} icon={<X size={12} aria-hidden />} />
        </div>
      )}
      {failed && (
        <div className="mt-2 flex justify-end gap-2">
          <Button label="放弃" size="sm" variant="ghost" onClick={() => dismissJob(job.id)} icon={<X size={12} aria-hidden />} />
          <Button label={cancelled ? "继续生成" : "重试"} size="sm" variant="secondary" onClick={() => void retryJob(job.id)} icon={<RefreshCw size={12} aria-hidden />} />
        </div>
      )}
    </div>
  );
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.max(1, Math.round(seconds / 60))} 分钟`;
}
