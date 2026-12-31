import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { AlertCircle, Download, ExternalLink, RotateCcw, Star } from "@/icons/lucide-compat";
import { useVideogenFavoritesStore } from "../../../stores/videogen-favorites-store";
import { ToolcraftButton as Button } from "@openreel/ui";
import { SUBTITLE_STYLE_PRESETS } from "@openreel/core";
import type { VideoEvalReport, VideogenClipRendition, VideogenJobDTO, VideogenReviewStatus, VideogenUpscaleRendition } from "@openreel/plugin-sdk";
import { apiRequest, resolveServerUrl } from "../../../services/server-ai/api";
import { publish as publishToPlatform } from "../../../services/server-ai/agents";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";
import { useUIStore } from "../../../stores/ui-store";
import { useServerChatStore } from "../../../stores/server-chat-store";
import { toast } from "../../../stores/notification-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { MediaReviewPanel } from "./MediaReviewPanel";
import { copyTextToClipboard } from "./media-review-format";

interface JobAssets {
  characters: Array<{ id: string; name: string; appearance: string; anchorUrl?: string }>;
  stills: Array<{ sceneIndex: number; url: string }>;
  lastFrames: Array<{ sceneIndex: number; url: string }>;
}

const CLIP_SECONDS_OPTIONS: ReadonlyArray<{ seconds: number; label: string }> = [
  { seconds: 60, label: "1 分钟" },
  { seconds: 180, label: "3 分钟" },
  { seconds: 300, label: "5 分钟" },
];

type DirectPublishTarget = "youtube" | "bilibili";
type ClipPublishPlatform = "kuaishou" | "douyin";

const DIRECT_PUBLISH_CONNECTORS: Record<DirectPublishTarget, { connectorId: string; label: string }> = {
  youtube: { connectorId: "publish-youtube", label: "YouTube" },
  bilibili: { connectorId: "publish-bilibili", label: "B站" },
};

const CLIP_PUBLISH_CONNECTORS: Record<ClipPublishPlatform, { connectorId: string; label: string }> = {
  kuaishou: { connectorId: "publish-kuaishou", label: "快手" },
  douyin: { connectorId: "publish-douyin", label: "抖音" },
};

interface PublishOutcome {
  state: string;
  url?: string;
}

export function RenderedVideoCard({ job }: { job: VideogenJobDTO }): JSX.Element | null {
  const [inserting, setInserting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [bytes, setBytes] = useState<number | null>(null);
  const [poster, setPoster] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [evalReport, setEvalReport] = useState<VideoEvalReport | undefined>(job.eval);
  const [evaluating, setEvaluating] = useState(false);
  const [reviewStatus, setReviewStatus] = useState<VideogenReviewStatus>(job.reviewStatus ?? "pending");
  const [reviewNotes, setReviewNotes] = useState(job.reviewNotes ?? "");
  const [reviewing, setReviewing] = useState<VideogenReviewStatus | null>(null);
  const [upscaling, setUpscaling] = useState(false);
  const [slicing, setSlicing] = useState(false);
  const [clipSeconds, setClipSeconds] = useState(300);
  const [normalizeLoudness, setNormalizeLoudness] = useState(true);
  const [rendition, setRendition] = useState<VideogenUpscaleRendition | null>(job.publishRendition ?? null);
  const [clips, setClips] = useState<VideogenClipRendition[]>([]);
  const [publishingTarget, setPublishingTarget] = useState<string | null>(null);
  const [published, setPublished] = useState<Record<string, PublishOutcome>>({});
  const [assets, setAssets] = useState<JobAssets | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoTimeSec, setVideoTimeSec] = useState(0);
  const [videoDurationSec, setVideoDurationSec] = useState(0);
  const [isFavorite, setIsFavorite] = useState(() =>
    useVideogenFavoritesStore.getState().isFavorite(job.id),
  );
  const [reviewCounts, setReviewCounts] = useState({ total: 0, open: 0, fixed: 0, verified: 0 });
  const fps = Number(job.eval?.metrics?.fps || job.plan?.options?.fps || 24) || 24;
  const resolveSceneContext = useCallback((timeSec: number) => {
    const scenes = job.plan?.scenes ?? [];
    if (!scenes.length) return {};
    let cursor = 0;
    for (let i = 0; i < scenes.length; i += 1) {
      const dur = Math.max(0.1, Number(scenes[i]?.durationSec) || 3);
      if (timeSec < cursor + dur || i === scenes.length - 1) {
        const snippet = String(scenes[i]?.narration || scenes[i]?.subtitle || "").trim();
        return {
          segmentIndex: i,
          contextText: snippet ? snippet.slice(0, 120) : undefined,
        };
      }
      cursor += dur;
    }
    return {};
  }, [job.plan?.scenes]);
  useEffect(() => setEvalReport(job.eval), [job.eval]);
  useEffect(() => {
    setReviewStatus(job.reviewStatus ?? "pending");
    setReviewNotes(job.reviewNotes ?? "");
  }, [job.reviewStatus, job.reviewNotes]);
  useEffect(() => {
    if (job.publishRendition) setRendition(job.publishRendition);
  }, [job.publishRendition]);
  useEffect(() => {
    let cancelled = false;
    void apiRequest<JobAssets>(`/videogen/jobs/${job.id}/assets`)
      .then((payload) => { if (!cancelled) setAssets(payload); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [job.id, job.state]);
  const openModal = useUIStore((state) => state.openModal);
  const hasOpenProject = useProjectStore((state) => state.hasOpenProject);
  const setQuote = useServerChatStore((state) => state.setQuote);
  const toggleFavorite = useVideogenFavoritesStore((state) => state.toggleFavorite);
  const handleMouseEnter = useCallback(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    void video.play().catch(() => undefined);
  }, [failed]);
  const handleMouseLeave = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.pause();
    video.currentTime = 0;
  }, []);
  const handleVideoClick = useCallback(() => {
    const videoUrl = job.videoUrl ? resolveServerUrl(job.videoUrl) : null;
    if (videoUrl) window.open(videoUrl, "_blank", "noopener,noreferrer");
  }, [job.videoUrl]);
  const handleStarClick = useCallback(() => {
    toggleFavorite(job.id);
    setIsFavorite((value) => !value);
  }, [job.id, toggleFavorite]);
  if (!job.videoUrl) return null;
  const url = resolveServerUrl(job.videoUrl);
  const title = job.plan?.options?.title || `RunReel Video ${job.id.slice(0, 8)}`;
  const filename = `${safeName(title)}.mp4`;
  const reviewBlockedReason = reviewStatus === "pending"
    ? "请先审核 480p 审片成片并通过"
    : reviewStatus === "rejected"
      ? "审片已驳回，需重新生成并通过审核后才能转 720p"
      : !evalReport?.passed
        ? "质量自检尚未通过，请先重新自检或重生成"
        : null;
  const canUpscale = reviewBlockedReason === null;
  const publishUrl = job.publishVideoUrl ? resolveServerUrl(job.publishVideoUrl) : url;

  return (
    <section className="overflow-hidden rounded-lg border border-status-success/25 bg-bg-2" aria-label={`电影成片：${title}`}>
      <div className="group relative">
        <video
          key={reloadKey}
          ref={videoRef}
          src={url}
          poster={poster ?? undefined}
          crossOrigin="anonymous"
          playsInline
          muted
          preload="metadata"
          className="aspect-video w-full cursor-pointer bg-stage-bg object-contain"
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onClick={handleVideoClick}
          onLoadedMetadata={(event) => {
            if (Number.isFinite(event.currentTarget.duration)) {
              setVideoDurationSec(event.currentTarget.duration);
            }
          }}
          onLoadedData={(event) => {
            if (Number.isFinite(event.currentTarget.duration)) {
              setVideoDurationSec(event.currentTarget.duration);
            }
            setPoster(capturePoster(event.currentTarget) ?? poster);
          }}
          onTimeUpdate={(event) => setVideoTimeSec(event.currentTarget.currentTime || 0)}
          onSeeked={(event) => setVideoTimeSec(event.currentTarget.currentTime || 0)}
          onError={() => setFailed(true)}
        />
        <div className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100">
          <button
            type="button"
            aria-label="收藏"
            aria-pressed={isFavorite}
            title={isFavorite ? "取消收藏" : "收藏该成片"}
            onClick={() => void handleStarClick()}
            className={`pointer-events-auto grid h-7 w-7 place-items-center rounded-full border border-border/60 bg-bg-3/80 text-fg-2 shadow-sm backdrop-blur-sm transition-colors hover:bg-bg-3 hover:text-fg ${
              isFavorite ? "text-amber-400 hover:text-amber-300" : ""
            }`}
          >
            <Star size={13} fill={isFavorite ? "currentColor" : "none"} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="悬浮发布"
            title="发布"
            onClick={publishVideo}
            className="pointer-events-auto grid h-7 w-7 place-items-center rounded-full border border-border/60 bg-bg-3/80 text-fg-2 shadow-sm backdrop-blur-sm transition-colors hover:bg-bg-3 hover:text-fg"
          >
            <ExternalLink size={13} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="悬浮下载"
            title="下载"
            onClick={() => void download()}
            className="pointer-events-auto grid h-7 w-7 place-items-center rounded-full border border-border/60 bg-bg-3/80 text-fg-2 shadow-sm backdrop-blur-sm transition-colors hover:bg-bg-3 hover:text-fg"
          >
            <Download size={13} aria-hidden />
          </button>
        </div>
        {failed ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-stage-bg px-4 text-center">
            <AlertCircle size={18} className="text-status-error" aria-hidden />
            <div className="text-[11px] font-medium text-fg">成片无法加载</div>
            <p className="max-w-56 text-[10px] leading-relaxed text-fg-muted">
              本地服务可能已停止，或该成片文件已被清理。重启服务后可重新加载，也可以先下载文件。
            </p>
            <div className="mt-1 flex gap-1.5">
              <Button
                label="重新加载"
                size="sm"
                variant="secondary"
                icon={<RotateCcw size={12} aria-hidden />}
                onClick={() => {
                  setFailed(false);
                  setReloadKey((value) => value + 1);
                }}
              />
              <Button label="下载成片" size="sm" variant="primary" isLoading={downloading} onClick={() => void download()} />
            </div>
          </div>
        ) : null}
      </div>
      <div className="p-3">
        <div className="truncate text-[12px] font-semibold text-fg">{title}</div>
        <div className="mt-1 text-[10px] text-fg-muted">
          {formatDuration(job.durationSec ?? job.plan?.estimatedDurationSec ?? 0)} · {job.plan?.options?.resolution ?? 480}p {job.plan?.options?.aspectRatio ?? "16:9"} · {bytes === null ? "大小未知" : formatBytes(bytes)}
        </div>
        {job.plan?.scenes?.length ? (
          <div className="mt-1 text-[10px] text-fg-muted">计划 {formatDuration(job.plan.estimatedDurationSec ?? 0)} / 实际 {formatDuration(job.durationSec ?? 0)} · 场景 {job.plan.scenes.length}</div>
        ) : null}
        {job.warnings?.length ? (
          <ul className="mt-2 space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5" aria-label="生成降级提示">
            {job.warnings.map((warning) => (
              <li key={warning} className="flex items-start gap-1 text-[10px] leading-relaxed text-amber-600 dark:text-amber-400">
                <span aria-hidden>⚠</span>
                <span className="min-w-0">{warning}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {evalReport ? (
          <div className={`mt-2 rounded-md border px-2 py-1.5 ${evalReport.passed ? "border-status-success/30 bg-status-success/10" : "border-amber-500/30 bg-amber-500/10"}`} aria-label="视频质量自检结果">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-fg">
                质量自检 {evalReport.score} 分 · {gradeLabel(evalReport.grade)} · {evalReport.passed ? "通过" : "待优化"}
              </div>
              <button
                type="button"
                disabled={evaluating}
                onClick={() => void reevaluate()}
                className="shrink-0 text-[10px] text-violet-600 underline-offset-2 hover:underline disabled:opacity-50 dark:text-violet-300"
              >
                {evaluating ? "自检中…" : "重新自检"}
              </button>
            </div>
            <div className="mt-1 text-[10px] text-fg-muted">
              冻结 {Math.round(evalReport.metrics.freezeRatio * 100)}% · 黑屏 {Math.round(evalReport.metrics.blackRatio * 100)}% · {evalReport.metrics.fps.toFixed(0)} fps · {evalReport.metrics.width}x{evalReport.metrics.height}
              {evalReport.loudness
                ? ` · 响度 ${evalReport.loudness.integratedLufs.toFixed(1)} LUFS / ${evalReport.loudness.truePeakDb.toFixed(1)} dBTP${evalReport.loudness.withinTarget ? "" : "（偏离目标）"}`
                : ""}
            </div>
            {evalReport.look?.issues?.length ? (
              <ul className="mt-1 space-y-0.5" aria-label="Look 预检问题">
                {evalReport.look.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`} className="text-[10px] leading-relaxed text-amber-600 dark:text-amber-400">
                    · {issue.message}
                  </li>
                ))}
              </ul>
            ) : null}
            {evalReport.look?.sheetUrl ? (
              <a
                href={resolveServerUrl(evalReport.look.sheetUrl)}
                target="_blank"
                rel="noreferrer"
                className="mt-1.5 block"
                aria-label="打开 Look 联系表"
              >
                <img
                  src={resolveServerUrl(evalReport.look.sheetUrl)}
                  alt="Look 联系表（抽帧预览）"
                  loading="lazy"
                  className="w-full rounded border border-border object-cover"
                />
              </a>
            ) : null}
            {evalReport.vision?.notes ? (
              <div className="mt-1 text-[10px] leading-relaxed text-fg-muted">视觉复评：{evalReport.vision.notes}</div>
            ) : null}
            {evalReport.suggestions.length ? (
              <ul className="mt-1 space-y-0.5">
                {evalReport.suggestions.map((suggestion) => (
                  <li key={suggestion} className="text-[10px] leading-relaxed text-fg-muted">· {suggestion}</li>
                ))}
              </ul>
            ) : null}
            {evalReport.checks?.length ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {evalReport.checks.map((c) => (
                  <span key={c.name} className={`rounded px-1.5 py-0.5 text-[9px] ${c.passed ? "bg-status-success/10 text-status-success" : "bg-amber-500/10 text-amber-600 dark:text-amber-400"}`} title={c.detail ?? c.name}>
                    {c.passed ? "✓" : "!"} {c.name}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="mt-2 rounded-md border border-border bg-bg-1 px-2 py-1.5" aria-label="480p 审片审核">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[10px] font-medium text-fg-muted">
              480p 审片审核 · {reviewStatus === "approved" ? "已通过" : reviewStatus === "rejected" ? "已驳回" : "待审核"}
              {reviewCounts.open > 0 ? (
                <span className="ml-1 rounded bg-red-500/15 px-1 py-0.5 text-[9px] text-red-500 dark:text-red-400">
                  待改 {reviewCounts.open} 帧
                </span>
              ) : null}
            </div>
            {job.reviewedAt ? (
              <span className="shrink-0 text-[9px] text-fg-muted">{new Date(job.reviewedAt).toLocaleString()}</span>
            ) : null}
          </div>
          <input
            value={reviewNotes}
            onChange={(event) => setReviewNotes(event.target.value)}
            placeholder="审核备注（可选）"
            aria-label="审核备注"
            className="mt-1 w-full rounded border border-border bg-bg-2 px-1.5 py-1 text-[10px] text-fg outline-none focus:border-accent"
          />
          <div className="mt-1.5 flex flex-wrap gap-1">
            <button
              type="button"
              disabled={reviewing !== null || !evalReport?.passed || reviewStatus === "approved"}
              title={!evalReport?.passed ? "质量自检尚未通过" : undefined}
              onClick={() => void submitReview("approved")}
              className="rounded border border-status-success/40 bg-status-success/10 px-2 py-0.5 text-[10px] text-status-success disabled:cursor-not-allowed disabled:opacity-40"
            >
              {reviewing === "approved" ? "提交中…" : "审核通过"}
            </button>
            <button
              type="button"
              disabled={reviewing !== null || reviewStatus === "rejected"}
              onClick={() => void submitReview("rejected")}
              className="rounded border border-status-error/40 bg-status-error/10 px-2 py-0.5 text-[10px] text-status-error disabled:cursor-not-allowed disabled:opacity-40"
            >
              {reviewing === "rejected" ? "提交中…" : "驳回"}
            </button>
            {reviewStatus !== "pending" ? (
              <button
                type="button"
                disabled={reviewing !== null}
                onClick={() => void submitReview("pending")}
                className="rounded border border-border px-2 py-0.5 text-[10px] text-fg-muted hover:bg-hover disabled:opacity-40"
              >
                {reviewing === "pending" ? "提交中…" : "重置待审"}
              </button>
            ) : null}
          </div>
          {!evalReport?.passed ? (
            <div className="mt-1 text-[9px] leading-relaxed text-amber-600 dark:text-amber-400">
              自动质量自检通过后才能人工审核通过；可先重新自检或重生成。
            </div>
          ) : null}
        </div>
        <MediaReviewPanel
          targetType="video"
          targetId={job.id}
          title={title}
          fps={fps}
          metaSummary={`${job.plan?.options?.resolution ?? 480}p 审片版 · ${Math.round(fps)}fps`}
          currentTimeSec={videoTimeSec}
          durationSec={videoDurationSec || job.durationSec || job.plan?.estimatedDurationSec || 0}
          getCurrentTime={() => videoRef.current?.currentTime ?? videoTimeSec}
          seekTo={(sec) => {
            if (videoRef.current) {
              videoRef.current.currentTime = sec;
              videoRef.current.pause();
            }
            setVideoTimeSec(sec);
          }}
          pause={() => videoRef.current?.pause()}
          resolveContext={resolveSceneContext}
          onCountsChange={setReviewCounts}
          onSendToAi={(exportText) => {
            setQuote({ jobId: job.id, title });
            void copyTextToClipboard(exportText).then((ok) => {
              toast.success(
                "已引用该视频并准备修改清单",
                ok ? "问题清单已复制，直接粘贴到 AI 对话框发送即可。" : "请点击「一键复制全部问题」粘贴到对话框。",
              );
            });
          }}
        />
        {job.plan?.scenes?.length ? (
          <div className="mt-2 rounded-md border border-border bg-bg-1 px-2 py-1.5" aria-label="镜头控制">
            <div className="mb-1 flex items-center gap-2 text-[10px] font-medium text-fg-muted">
              <span className="flex-1">镜头控制（锁定/单镜重生成）</span>
              <button type="button" className="shrink-0 rounded border border-status-success/30 px-1.5 py-0.5 text-[9px] text-status-success hover:bg-status-success/10" onClick={() => { void (async () => {
                const auditScenes = ((job.plan as any)?.audit?.scenes ?? []) as Array<{index:number;status:string}>;
                const bad = new Set(auditScenes.filter((s) => s.status === 'fail' || s.status === 'warn').map((s) => s.index));
                const targets = (job.plan?.scenes ?? []).map((sc, i) => ({ i, locked: !!sc.locked, auditBad: bad.has(sc.index) || bad.has(i), status: job.sceneStatus?.find((s) => s.index === i)?.state ?? '' })).filter((x) => !x.locked && !x.auditBad && x.status !== 'failed');
                if (!targets.length) { toast.info('没有可锁定的通过镜头', '仅锁定审核通过且未失败的镜头'); return; }
                for (const t of targets) { await useVideogenJobsStore.getState().updateScene(job.id, t.i, { locked: true }); }
                toast.success('已锁定通过镜头', `共 ${targets.length} 个镜头`);
              })(); }}>锁定通过镜头</button>
              <button type="button" className="shrink-0 rounded border border-status-warning/30 px-1.5 py-0.5 text-[9px] text-status-warning hover:bg-status-warning/10" onClick={() => { void (async () => {
                const auditScenes = ((job.plan as any)?.audit?.scenes ?? []) as Array<{index:number;status:string}>;
                const bad = new Set(auditScenes.filter((s) => s.status === 'fail' || s.status === 'warn').map((s) => s.index));
                const targets = (job.plan?.scenes ?? []).map((sc, i) => ({ i, locked: !!sc.locked, status: job.sceneStatus?.find((s) => s.index === i)?.state ?? '', auditBad: bad.has(sc.index) || bad.has(i) })).filter((x) => !x.locked && (x.status === 'failed' || x.auditBad));
                if (!targets.length) { toast.info('没有可重跑的问题镜头', '失败或审核告警且未锁定的镜头才会重跑'); return; }
                for (const t of targets) { await useVideogenJobsStore.getState().regenerateScene(job.id, t.i); }
                toast.success('已提交问题镜头重生成', `共 ${targets.length} 个镜头`);
              })(); }}>重跑问题镜头</button>
            </div>
            <div className="space-y-1">
              {job.plan.scenes.map((scene, i) => {
                const status = job.sceneStatus?.find((s) => s.index === i)?.state ?? (scene.locked ? "locked" : "pending");
                return (
                  <div key={i} className="flex items-center gap-1.5 text-[10px]">
                    <span className="w-8 shrink-0 text-fg-muted">#{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate text-fg-2" title={scene.narration}>{scene.narration?.slice(0, 24) || "镜头"}</span>
                    <span className="shrink-0 text-[9px] text-fg-muted">{status}</span>
                    <button type="button" className="shrink-0 rounded border border-border px-1 py-0.5 text-[9px] text-fg-muted hover:bg-hover" onClick={() => void useVideogenJobsStore.getState().updateScene(job.id, i, { locked: !scene.locked })}>{scene.locked ? "解锁" : "锁定"}</button>
                    <button type="button" className="shrink-0 rounded border border-violet-500/30 px-1 py-0.5 text-[9px] text-violet-600 hover:bg-violet-500/10 dark:text-violet-300" onClick={() => void useVideogenJobsStore.getState().regenerateScene(job.id, i)}>重生成</button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {assets && (assets.characters.some((character) => character.anchorUrl) || assets.stills.length > 0) ? (
          <div className="mt-2 space-y-1.5" aria-label="角色锚点与分镜图">
            {assets.characters.some((character) => character.anchorUrl) ? (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                <span className="shrink-0 text-[9px] font-medium text-fg-muted">角色锚点</span>
                {assets.characters.filter((character) => character.anchorUrl).map((character) => (
                  <div key={character.id} className="shrink-0 text-center">
                    <img
                      src={resolveServerUrl(character.anchorUrl!)}
                      alt={`角色锚点：${character.name}`}
                      loading="lazy"
                      className="h-12 w-12 rounded border border-accent/30 object-cover"
                    />
                    <div className="mt-0.5 max-w-12 truncate text-[9px] text-fg-muted">{character.name}</div>
                  </div>
                ))}
              </div>
            ) : null}
            {assets.stills.length ? (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                <span className="shrink-0 text-[9px] font-medium text-fg-muted">分镜图</span>
                {assets.stills.map((still) => (
                  <div key={still.sceneIndex} className="shrink-0 text-center">
                    <img
                      src={resolveServerUrl(still.url)}
                      alt={`第 ${still.sceneIndex + 1} 镜分镜图`}
                      loading="lazy"
                      className="h-12 w-20 rounded border border-border object-cover"
                    />
                    <div className="mt-0.5 text-[9px] text-fg-muted">{still.sceneIndex + 1}</div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="mt-3 grid grid-cols-4 gap-1">
          <Button label="插入时间线" size="sm" variant="primary" className="whitespace-nowrap px-1.5 text-[10px]" isLoading={inserting} isDisabled={!hasOpenProject} onClick={() => void insert()} />
          <Button label="让 AI 改" size="sm" variant="ghost" onClick={() => setQuote({ jobId: job.id, title })} className="whitespace-nowrap border border-violet-500/40 bg-violet-500/15 px-1.5 text-[10px] text-violet-600 hover:bg-violet-500/25 hover:text-violet-700 dark:text-violet-300 dark:hover:text-violet-200" />
          <Button label="发布" size="sm" variant="ghost" onClick={publishVideo} className="whitespace-nowrap border border-emerald-600/40 bg-emerald-600/10 px-1.5 text-[10px] text-emerald-600 hover:bg-emerald-600/25 dark:text-emerald-400" />
          <Button label="下载" size="sm" variant="secondary" className="whitespace-nowrap px-1.5 text-[10px]" isLoading={downloading} onClick={() => void download()} />
        </div>
        <div className="mt-1.5 grid grid-cols-2 gap-1">
          <Button label="转 720p 发布版" size="sm" variant="secondary" className="whitespace-nowrap px-1.5 text-[10px]" isLoading={upscaling} isDisabled={!canUpscale} onClick={() => void upscale720()} />
          <Button
            label={`切 ${clipSeconds === 300 ? "≤5 分钟" : `${clipSeconds / 60} 分钟`}短视频`}
            size="sm"
            variant="secondary"
            className="whitespace-nowrap px-1.5 text-[10px]"
            isLoading={slicing}
            onClick={() => void sliceClips()}
          />
        </div>
        <div className="mt-1.5 flex items-center gap-1 text-[9px] text-fg-muted" aria-label="切片时长">
          <span className="shrink-0">切片时长</span>
          {CLIP_SECONDS_OPTIONS.map((option) => (
            <button
              key={option.seconds}
              type="button"
              aria-pressed={clipSeconds === option.seconds}
              disabled={slicing || publishingTarget !== null}
              onClick={() => setClipSeconds(option.seconds)}
              className={`rounded border px-1.5 py-0.5 transition-colors disabled:opacity-50 ${
                clipSeconds === option.seconds
                  ? "border-accent/60 bg-accent-soft text-accent"
                  : "border-border text-fg-muted hover:border-accent/40 hover:text-fg"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="mt-1.5 grid grid-cols-2 gap-1" aria-label="提交待复核的 YouTube 与 B站发布请求">
          {(["youtube", "bilibili"] as const).map((target) => {
            const meta = DIRECT_PUBLISH_CONNECTORS[target];
            const busy = publishingTarget === target;
            return (
              <Button
                key={target}
                label={busy ? `提交 ${meta.label} 请求…` : `提交待确认 · ${meta.label}`}
                size="sm"
                variant="ghost"
                className="whitespace-nowrap border border-red-500/30 bg-red-500/10 px-1.5 text-[10px] text-red-600 hover:bg-red-500/20 dark:text-red-400"
                isLoading={busy}
                isDisabled={publishingTarget !== null}
                onClick={() => void publishDirect(target)}
              />
            );
          })}
        </div>
        {published.youtube || published.bilibili ? (
          <div className="mt-1.5 space-y-0.5 rounded-md border border-border bg-bg-1 px-2 py-1.5 text-[10px]" aria-label="一键发布状态">
            {(["youtube", "bilibili"] as const).map((target) => {
              const outcome = published[target];
              if (!outcome) return null;
              const meta = DIRECT_PUBLISH_CONNECTORS[target];
              return (
                <div key={target} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-fg-2">
                    {meta.label} · {publishStateLabel(outcome.state)}
                  </span>
                  {outcome.url ? (
                    <a href={outcome.url} target="_blank" rel="noreferrer" className="shrink-0 text-accent underline-offset-2 hover:underline">
                      打开
                    </a>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        <label className="mt-1.5 flex items-center gap-1.5 text-[9px] text-fg-muted" aria-label="720p 与切片响度标准化">
          <input
            type="checkbox"
            checked={normalizeLoudness}
            onChange={(event) => setNormalizeLoudness(event.target.checked)}
          />
          <span>响度标准化（-14 LUFS / -1 dBTP，720p 与切片输出）</span>
        </label>
        {reviewBlockedReason ? (
          <div className="mt-1 text-[9px] leading-relaxed text-fg-muted" aria-label="720p 门禁提示">{reviewBlockedReason}</div>
        ) : null}
        {rendition && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-border bg-bg-1 px-2 py-1.5 text-[10px]" aria-label="720p 发布版">
            <span className="min-w-0 truncate text-fg-2">
              720p 发布版 · {rendition.width}×{rendition.height}
              {typeof rendition.durationSec === "number" ? ` · ${formatDuration(rendition.durationSec)}` : ""}
            </span>
            <a
              href={resolveServerUrl(rendition.url)}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 text-accent underline-offset-2 hover:underline"
            >
              打开
            </a>
          </div>
        )}
        {clips.length > 0 && (
          <div className="mt-2 space-y-1 rounded-md border border-border bg-bg-1 px-2 py-1.5" aria-label="短视频切片">
            <div className="text-[10px] font-medium text-fg-muted">短视频切片（9:16 · 每段 ≤{clipSeconds / 60} 分钟）</div>
            {clips.map((clip) => (
              <div key={clip.index} className="space-y-1 border-b border-border/60 pb-1 last:border-b-0 last:pb-0">
                <div className="flex items-center justify-between gap-2 text-[10px]">
                  <span className="min-w-0 truncate text-fg-2">
                    {clip.title} · {formatDuration(clip.durationSec)}
                  </span>
                  <a
                    href={resolveServerUrl(clip.url)}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 text-accent underline-offset-2 hover:underline"
                  >
                    打开
                  </a>
                </div>
                <div className="flex flex-wrap items-center gap-1" aria-label={`切片 ${clip.index + 1} 发布`}>
                  {(["kuaishou", "douyin"] as const).map((platform) => {
                    const meta = CLIP_PUBLISH_CONNECTORS[platform];
                    const key = `${clip.index}:${platform}`;
                    const busy = publishingTarget === key;
                    const outcome = published[key];
                    return (
                      <span key={platform} className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={publishingTarget !== null}
                          onClick={() => void publishClip(clip, platform)}
                          className="rounded border border-orange-500/40 bg-orange-500/10 px-1.5 py-0.5 text-[9px] text-orange-600 transition-colors hover:bg-orange-500/20 disabled:opacity-50 dark:text-orange-400"
                        >
                          {busy ? `提交${meta.label}请求中…` : `申请发布${meta.label}`}
                        </button>
                        {outcome?.state === "published" && outcome.url ? (
                          <a href={outcome.url} target="_blank" rel="noreferrer" className="text-[9px] text-accent underline-offset-2 hover:underline">
                            已发布
                          </a>
                        ) : outcome ? (
                          <span className="text-[9px] text-fg-muted">{publishStateLabel(String(outcome.state))}</span>
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <MetadataLoader url={url} onBytes={setBytes} />
    </section>
  );

  async function insert() {
    if (!job.videoUrl) return;
    setInserting(true);
    try {
      const blob = await fetchVideoBlob();
      const file = new File([blob], filename, { type: blob.type || "video/mp4" });
      // Capture the action set once: Zustand replaces the state object after
      // each mutation, but these closures keep working against the live store.
      const projectStore = useProjectStore.getState();
      const imported = await projectStore.importMedia(file);
      if (!imported.success || !imported.actionId) throw new Error(imported.error?.message || "无法注册成片媒体");

      const startTime = useTimelineStore.getState().playheadPosition;
      const placed = await projectStore.addClipToNewTrack(imported.actionId, startTime);
      if (!placed.success) throw new Error(placed.error?.message || "无法插入视频片段");

      const inserted = useProjectStore
        .getState()
        .project.timeline.tracks.flatMap((track) => track.clips)
        .find((clip) => clip.mediaId === imported.actionId && clip.startTime === startTime);
      const clipId = inserted?.id;

      // 1) 字幕层：按每页时长把字幕拆成独立、可编辑的字幕片段。
      const scenes = job.plan?.scenes ?? [];
      let cursor = startTime;
      for (const scene of scenes) {
        const text = (scene.subtitle || scene.narration || "").trim();
        const duration = Math.max(0.5, Number(scene.durationSec) || 3);
        if (text) {
          await projectStore.addSubtitle(
            {
              id: `videogen-${crypto.randomUUID()}`,
              text,
              startTime: cursor + 0.05,
              endTime: cursor + duration - 0.05,
              style: SUBTITLE_STYLE_PRESETS.default,
            },
            {
              captionSource: "videogen",
              captionSourceClipId: clipId,
            },
          );
        }
        cursor += duration;
      }

      // 2) 音频层：把成片里的声音分离到独立的「背景音乐」轨，视频片段静音。
      let audioTrackId: string | undefined;
      if (clipId) {
        const separated = await projectStore.separateAudio(clipId);
        if (separated.success) {
          const audioTrack = useProjectStore
            .getState()
            .project.timeline.tracks.find((track) =>
              track.clips.some((clip) => clip.metadata?.separatedFromClipId === clipId),
            );
          if (audioTrack) {
            audioTrackId = audioTrack.id;
            await projectStore.renameTrack(audioTrack.id, "背景音乐");
          }
        }
      }

      // 3) 图层顺序：字幕在最上，音频居中，视频在最下。
      const fresh = useProjectStore.getState().project;
      const captionTrack = fresh.timeline.tracks.find(
        (track) =>
          track.role === "captions" &&
          track.clips.some((clip) => clip.metadata?.captionSourceClipId === clipId),
      );
      if (captionTrack) await projectStore.reorderTrack(captionTrack.id, 0);
      if (audioTrackId) await projectStore.reorderTrack(audioTrackId, 1);

      toast.success(
        "已插入时间线 · 三层结构",
        `字幕 ${scenes.length} 条 / 背景音乐 ${audioTrackId ? "1" : "0"} 层 / 视频 1 层`,
      );
    } catch (error) {
      toast.error("插入时间线失败", error instanceof Error ? error.message : undefined);
    } finally {
      setInserting(false);
    }
  }

  /** Fetch the finished video and hand it to the browser as a same-origin
   * blob. A cross-origin `<a download>` is ignored by browsers, which would
   * save the file under the raw server UUID instead of the plan title. */
  async function download() {
    if (downloading) return;
    setDownloading(true);
    try {
      const blob = await fetchVideoBlob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    } catch (error) {
      toast.error("下载失败", error instanceof Error ? error.message : undefined);
      window.open(url, "_blank", "noopener");
    } finally {
      setDownloading(false);
    }
  }

  async function reevaluate() {
    if (evaluating) return;
    setEvaluating(true);
    try {
      const updated = await apiRequest<VideogenJobDTO>(`/videogen/jobs/${encodeURIComponent(job.id)}/eval`, { method: "POST" });
      setEvalReport(updated.eval);
      toast.success("质量自检完成", updated.eval ? `${updated.eval.score} 分 · ${updated.eval.passed ? "通过" : "待优化"}` : undefined);
    } catch (error) {
      toast.error("质量自检失败", error instanceof Error ? error.message : undefined);
    } finally {
      setEvaluating(false);
    }
  }

  async function submitReview(status: VideogenReviewStatus) {
    if (reviewing) return;
    setReviewing(status);
    try {
      const updated = await apiRequest<VideogenJobDTO>(
        `/videogen/jobs/${encodeURIComponent(job.id)}/review`,
        {
          method: "POST",
          body: JSON.stringify({ status, notes: reviewNotes.trim() || undefined }),
        },
      );
      setReviewStatus(updated.reviewStatus ?? status);
      setReviewNotes(updated.reviewNotes ?? "");
      if (updated.eval) setEvalReport(updated.eval);
      if (updated.publishRendition !== undefined) setRendition(updated.publishRendition ?? null);
      useVideogenJobsStore.getState().upsertJob(updated);
      toast.success(
        status === "approved" ? "审片已通过 · 可转 720p 发布版" : status === "rejected" ? "审片已驳回" : "已重置为待审核",
      );
    } catch (error) {
      toast.error("审核提交失败", error instanceof Error ? error.message : undefined);
    } finally {
      setReviewing(null);
    }
  }

  /** 480p review cut → 720p publish rendition (ffmpeg lanczos upscale on the server). */
  async function upscale720() {
    if (!canUpscale) {
      toast.error("暂不能转 720p", reviewBlockedReason ?? undefined);
      return;
    }
    if (upscaling) return;
    setUpscaling(true);
    try {
      const result = await apiRequest<VideogenUpscaleRendition>(
        `/videogen/jobs/${encodeURIComponent(job.id)}/upscale`,
        {
          method: "POST",
          body: JSON.stringify({ loudness: normalizeLoudness ? "short-video" : false }),
        },
      );
      setRendition(result);
      toast.success("720p 发布版已生成", `${result.width}×${result.height} · 可在卡片下方打开`);
    } catch (error) {
      toast.error("转 720p 失败", error instanceof Error ? error.message : undefined);
    } finally {
      setUpscaling(false);
    }
  }

  /** Cut ≤5 minute 9:16 short clips for Kuaishou / Douyin publishing. */
  async function sliceClips() {
    if (slicing) return;
    setSlicing(true);
    try {
      const sourceDuration = videoDurationSec || job.durationSec || job.plan?.estimatedDurationSec || clipSeconds;
      const count = Math.max(1, Math.min(4, Math.ceil(sourceDuration / clipSeconds)));
      const result = await apiRequest<{ clips: VideogenClipRendition[] }>(
        `/videogen/jobs/${encodeURIComponent(job.id)}/clips`,
        {
          method: "POST",
          body: JSON.stringify({
            count,
            targetDurationSec: clipSeconds,
            aspectRatio: "9:16",
            loudness: normalizeLoudness ? "short-video" : false,
          }),
        },
      );
      setClips(result.clips ?? []);
      setPublished((current) => {
        const next = { ...current };
        for (const key of Object.keys(next)) if (key.includes(":")) delete next[key];
        return next;
      });
      toast.success("短视频切片已生成", `${result.clips?.length ?? 0} 段 · 9:16 竖屏 · 每段 ≤${clipSeconds / 60} 分钟`);
    } catch (error) {
      toast.error("切短视频失败", error instanceof Error ? error.message : undefined);
    } finally {
      setSlicing(false);
    }
  }

  function buildPublishDescription(): string {
    const narration = (job.plan?.scenes ?? [])
      .map((scene) => String(scene.narration || "").trim())
      .filter(Boolean)
      .join("\n");
    return (narration || title).slice(0, 4500);
  }

  /** Stage a request; the user reviews exact metadata in Publish Center before submission. */
  async function publishDirect(target: DirectPublishTarget) {
    if (publishingTarget) return;
    const meta = DIRECT_PUBLISH_CONNECTORS[target];
    setPublishingTarget(target);
    try {
      const record = await publishToPlatform({
        connectorId: meta.connectorId,
        videogenJobId: job.id,
        title: title.slice(0, 100),
        description: buildPublishDescription(),
        tags: ["OpenReel", "AI视频", "电影级"],
        privacy: "public",
        manualConfirm: false,
      });
      setPublished((current) => ({
        ...current,
        [target]: { state: String(record.state ?? ""), url: record.url },
      }));
      toast.success(
        record.state === "failed" ? `${meta.label} 发布失败` : `${meta.label} 已进入待确认队列`,
        record.url ?? (record.state === "failed" ? record.error ?? "请检查连接器凭据" : `状态：${record.state}`),
      );
    } catch (error) {
      toast.error(`${meta.label} 发布失败`, error instanceof Error ? error.message : undefined);
    } finally {
      setPublishingTarget(null);
    }
  }

  /** Stage a sliced-clip request; final submission requires Publish Center confirmation. */
  async function publishClip(clip: VideogenClipRendition, platform: ClipPublishPlatform) {
    const meta = CLIP_PUBLISH_CONNECTORS[platform];
    const key = `${clip.index}:${platform}`;
    if (publishingTarget) return;
    setPublishingTarget(key);
    try {
      const record = await publishToPlatform({
        connectorId: meta.connectorId,
        videoPath: clip.url,
        qualityGateJobId: job.id,
        title: `${title} · 切片 ${clip.index + 1}`.slice(0, 100),
        description: buildPublishDescription(),
        tags: ["OpenReel", "AI视频", "短视频"],
        privacy: "public",
        manualConfirm: false,
      });
      setPublished((current) => ({
        ...current,
        [key]: { state: String(record.state ?? ""), url: record.url },
      }));
      toast.success(
        record.state === "failed" ? `${meta.label} 发布失败` : `${meta.label} 已进入待确认队列`,
        record.url ?? (record.state === "failed" ? record.error ?? "请检查连接器凭据" : `状态：${record.state}`),
      );
    } catch (error) {
      toast.error(`${meta.label} 发布失败`, error instanceof Error ? error.message : undefined);
    } finally {
      setPublishingTarget(null);
    }
  }

  async function fetchVideoBlob(): Promise<Blob> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`成片下载失败 (${response.status})`);
    return await response.blob();
  }

  function publishVideo() {
    const target = job.publishVideoUrl ?? job.videoUrl;
    if (!target) return;
    openModal("publishCenter", { videoPath: target, videoUrl: publishUrl, title, videogenJobId: job.id });
  }
}

function publishStateLabel(state: string): string {
  if (state === "awaiting_manual_confirm") return "待确认";
  if (state === "queued_remote") return "已上传待平台处理";
  if (state === "published") return "已发布";
  if (state === "failed") return "发布失败";
  return state;
}

/** Grab a frame from the loaded video so the card never sits on a blank
 * stage while the media element buffers (or after it fails). */
function capturePoster(video: HTMLVideoElement): string | null {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) return null;
  try {
    const scale = Math.min(640 / width, 1);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  } catch {
    // Tainted canvas or a decoder hiccup — the native frame is still shown.
    return null;
  }
}

function MetadataLoader({ url, onBytes }: { url: string; onBytes: (bytes: number | null) => void }): null {
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { method: "HEAD", signal: controller.signal }).then((response) => {
      const value = Number(response.headers.get("content-length"));
      if (response.ok && Number.isFinite(value) && value > 0) onBytes(value);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [url, onBytes]);
  return null;
}

function gradeLabel(grade: VideoEvalReport["grade"]): string {
  return grade === "excellent" ? "优秀" : grade === "good" ? "良好" : grade === "fair" ? "一般" : "较差";
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, "-").slice(0, 80) || "openreel-video";
}
