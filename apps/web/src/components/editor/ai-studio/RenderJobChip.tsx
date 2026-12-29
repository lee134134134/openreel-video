import { useEffect, useRef, useState } from "react";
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

export function RenderJobChip({
  job,
  focusedSceneIndex,
}: {
  job: VideogenJobDTO;
  focusedSceneIndex?: number;
}): JSX.Element {
  const retryJob = useVideogenJobsStore((state) => state.retryJob);
  const cancelJob = useVideogenJobsStore((state) => state.cancelJob);
  const dismissJob = useVideogenJobsStore((state) => state.dismissJob);
  const reviewScene = useVideogenJobsStore((state) => state.reviewScene);
  const regenerateScene = useVideogenJobsStore((state) => state.regenerateScene);
  const composeReviewedScenes = useVideogenJobsStore((state) => state.composeReviewedScenes);
  const streamError = useVideogenJobsStore((state) => state.errors[job.id]);
  const cancelled = job.state === "cancelled";
  const failed = job.state === "failed" || cancelled;
  const awaitingReview = job.state === "awaiting_scene_review";
  const draft = job.state === "draft";
  const running = job.state === "queued" || job.state === "running";
  const [busyScene, setBusyScene] = useState<number | null>(null);
  const [reviewNotesDrafts, setReviewNotesDrafts] = useState<Record<number, string>>({});
  const focusedSceneRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (typeof focusedSceneIndex !== "number") return;
    focusedSceneRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [focusedSceneIndex, job.id]);
  const percent = Math.max(0, Math.min(100, Math.round(job.progress <= 1 ? job.progress * 100 : job.progress)));
  const stage = STAGES[job.stage ?? job.state] ?? job.stage ?? "生成镜头";
  const elapsed = Math.max(0, Date.now() - new Date(job.createdAt).getTime()) / 1000;
  const remaining = percent >= 5 && percent < 100 ? Math.round(elapsed * (100 - percent) / percent) : null;
  const sceneStatus = job.sceneStatus ?? [];
  const allScenesApproved = job.plan.scenes.length > 0 &&
    job.plan.scenes.every((_, index) => {
      const current = sceneStatus.find((scene) => scene.index === index);
      return current?.reviewStatus === "approved" &&
        Boolean(current.clipFingerprint) &&
        current.reviewFingerprint === current.clipFingerprint;
    });

  const runSceneAction = async (sceneIndex: number, action: () => Promise<void>): Promise<void> => {
    setBusyScene(sceneIndex);
    try {
      await action();
    } finally {
      setBusyScene(null);
    }
  };

  return (
    <div className={`rounded-lg border p-3 ${failed ? "border-status-error/35 bg-status-error/10" : awaitingReview ? "border-status-warning/40 bg-status-warning/5" : "border-border bg-bg-2"}`} role="status">
      <div className="flex items-center gap-2">
        {failed
          ? <AlertCircle size={15} className="shrink-0 text-status-error" aria-hidden />
          : awaitingReview
            ? <AlertCircle size={15} className="shrink-0 text-status-warning" aria-hidden />
            : <LoaderCircle size={15} className="shrink-0 animate-spin text-accent" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-medium text-fg">{job.plan?.options?.title ?? `RunReel Video ${job.id.slice(0, 8)}`}</div>
          <div className={`mt-0.5 text-[10px] ${failed ? "text-status-error" : "text-fg-muted"}`}>
            {failed
              ? `${cancelled ? "已中断（可继续）" : "生成失败"} · ${stage}`
              : awaitingReview
                ? `逐镜审核 · ${sceneStatus.filter((scene) => scene.reviewStatus === "approved" && scene.clipFingerprint === scene.reviewFingerprint).length}/${job.plan.scenes.length} 镜通过`
                : draft
                  ? "分镜已更新，等待重新生成"
                  : `${stage} · ${percent}% · 已用 ${formatEta(Math.round(elapsed))}${remaining !== null ? ` · 预计剩余 ${formatEta(remaining)}` : ""}`}
          </div>
        </div>
        {!failed && !awaitingReview && <span className="text-[11px] tabular-nums text-fg-2">{percent}%</span>}
      </div>
      {!failed && !awaitingReview && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-3" aria-label={`生成进度 ${percent}%`}>
          <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      )}
      {running && <p className="mt-1.5 text-[10px] text-fg-muted">生成中可中断；中断后会保留已完成镜头/分段，可点“继续生成”从断点恢复。</p>}
      {failed && <p className="mt-2 break-words text-[10px] leading-relaxed text-status-error">{job.error || streamError || "服务器未返回错误详情"}</p>}
      {!failed && streamError && <p className="mt-2 text-[10px] text-status-warning">{streamError}，正在等待重连。</p>}
      {awaitingReview && (
        <div className="mt-3 space-y-2 border-t border-border pt-3">
          <p className="text-[10px] leading-relaxed text-fg-muted">每个当前镜头都需人工检查并通过；拒绝不会自动重生成。审核记录绑定镜头素材指纹，素材变化后必须重新审核。</p>
          {job.plan.scenes.map((scene, index) => {
            const status = sceneStatus.find((candidate) => candidate.index === index);
            const canReview = Boolean(status?.previewUrl && status.clipFingerprint);
            const label = status?.reviewStatus === "approved" && status.reviewFingerprint === status.clipFingerprint
              ? "已通过"
              : status?.reviewStatus === "rejected"
                ? "需重做"
                : "待审核";
            return (
              <article
                key={`${job.id}-${index}`}
                ref={focusedSceneIndex === index ? focusedSceneRef : undefined}
                className={`rounded-md border p-2 ${focusedSceneIndex === index ? "border-accent bg-accent/5" : "border-border bg-bg-1"}`}
                aria-label={`第 ${index + 1} 镜审核`}
                data-review-status={status?.reviewStatus ?? "pending"}
                data-focused-scene={focusedSceneIndex === index ? "true" : undefined}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-medium text-fg">第 {index + 1} 镜 · {label}</span>
                  {status?.reviewNotes && <span className="truncate text-[9px] text-fg-muted">{status.reviewNotes}</span>}
                </div>
                <p className="mt-1 text-[9px] leading-relaxed text-fg-muted">{scene.narration || scene.visualPrompt}</p>
                {status?.previewUrl && status.previewKind === "video" && (
                  <video className="mt-2 max-h-48 w-full rounded bg-black" controls preload="metadata" src={status.previewUrl} aria-label={`第 ${index + 1} 镜预览`} />
                )}
                {status?.previewUrl && status.previewKind === "image" && (
                  <img className="mt-2 max-h-48 w-full rounded object-contain" src={status.previewUrl} alt={`第 ${index + 1} 镜预览`} />
                )}
                {status?.archivedTakes?.length ? (
                  <details className="mt-2 text-[9px] text-fg-muted">
                    <summary className="cursor-pointer">旧 take（{status.archivedTakes.length}）</summary>
                    <ul className="mt-1 space-y-1">
                      {status.archivedTakes.map((take) => (
                        <li key={`${take.fingerprint}-${take.archivedAt}`}>
                          {take.previewUrl
                            ? <a className="text-accent underline" href={take.previewUrl} target="_blank" rel="noreferrer">查看旧 take · {take.archivedAt}</a>
                            : <span>旧 take 已归档，预览不可用 · {take.archivedAt}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {!canReview && <p className="mt-1 text-[9px] text-status-warning">本镜安全预览不可用，不能直接通过；请重新生成镜头。</p>}
                <label className="mt-2 block text-[9px] text-fg-muted">
                  退回说明（可选，最多 500 字）
                  <textarea
                    aria-label={`第 ${index + 1} 镜退回说明`}
                    maxLength={500}
                    rows={2}
                    value={reviewNotesDrafts[index] ?? ""}
                    onChange={(event) => setReviewNotesDrafts((current) => ({ ...current, [index]: event.target.value }))}
                    className="mt-1 w-full resize-y rounded border border-border bg-bg-2 px-2 py-1 text-[10px] text-fg"
                  />
                </label>
                <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                  <Button
                    label="通过"
                    size="sm"
                    variant="secondary"
                    disabled={!canReview || busyScene !== null}
                    onClick={() => void runSceneAction(index, () => reviewScene(job.id, index, "approved", reviewNotesDrafts[index] ?? ""))}
                  />
                  <Button
                    label="拒绝"
                    size="sm"
                    variant="secondary"
                    disabled={!canReview || busyScene !== null}
                    onClick={() => void runSceneAction(index, () => reviewScene(job.id, index, "rejected", reviewNotesDrafts[index] ?? ""))}
                  />
                  <Button
                    label="重生成本镜"
                    size="sm"
                    variant="ghost"
                    disabled={busyScene !== null}
                    onClick={() => void runSceneAction(index, () => regenerateScene(job.id, index))}
                    icon={<RefreshCw size={11} aria-hidden />}
                  />
                </div>
              </article>
            );
          })}
          <div className="flex justify-end">
            <Button
              label={allScenesApproved ? "全部通过，开始合成 480p 审片版" : "全部当前镜头通过后才能合成"}
              size="sm"
              variant="primary"
              disabled={!allScenesApproved || busyScene !== null}
              onClick={() => void composeReviewedScenes(job.id)}
            />
          </div>
        </div>
      )}
      {running && (
        <div className="mt-2 flex justify-end gap-2">
          <Button label="中断生成" size="sm" variant="secondary" onClick={() => void cancelJob(job.id)} icon={<X size={12} aria-hidden />} />
        </div>
      )}
      {draft && (
        <div className="mt-2 flex justify-end">
          <Button label="按已修改分镜重新生成" size="sm" variant="secondary" onClick={() => void retryJob(job.id)} icon={<RefreshCw size={12} aria-hidden />} />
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
