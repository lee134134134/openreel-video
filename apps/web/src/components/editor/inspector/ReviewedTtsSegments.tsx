import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, RefreshCw, Volume2 } from "@/icons/lucide-compat";
import type { TtsTaskTarget } from "../../../services/server-ai/tasks";
import { resolveServerUrl } from "../../../services/server-ai/api";
import {
  createReviewedSegmentJob,
  getReviewedSegmentJob,
  mapReviewedSegmentsToTimeline,
  mergeReviewedSegments,
  reviewReviewedSegmentJob,
  ttsWorkspaceId,
  type ReviewedSegmentJob,
} from "../../../services/server-ai/tts";
import {
  isCurrentTtsPlacement,
  resolveLegacyTtsPlacementPatches,
  resolveTtsProjectPlacements,
  type TtsPlacedMap,
} from "../../../services/tts-project-placements";
import { useProjectStore } from "../../../stores/project-store";
import { toast } from "../../../stores/notification-store";
import {
  recordProjectTtsLocalAsset,
  recordProjectTtsTake,
  sha256Blob,
} from "../../../services/tts-project-ledger";
import type { ProjectTtsTakeReference } from "@openreel/core";

export interface ReviewedTtsSegment {
  key: string;
  /** Stable identity for this logical segment within its persisted review session. */
  segmentId: string;
  /** Changes whenever the segment text is edited. */
  sourceRevision: string;
  /** Identity of the most recently requested immutable generation attempt. */
  takeId?: string;
  text: string;
  jobId?: string;
  uploadId?: string;
  status: "idle" | ReviewedSegmentJob["status"];
  url?: string;
  durationSec?: number;
  accepted: boolean;
  reviewStatus?: "pending" | "accepted" | "rejected";
  needsRegeneration?: boolean;
  error?: string;
}

export function matchesReviewedTtsTaskTarget(
  segment: Pick<ReviewedTtsSegment, "segmentId" | "sourceRevision">,
  target?: TtsTaskTarget,
): boolean {
  return Boolean(
    target &&
    target.type === "tts-segment" &&
    segment.segmentId === target.segmentId &&
    (!target.sourceRevision || segment.sourceRevision === target.sourceRevision),
  );
}

export function matchesReviewedTtsTaskTake(
  segment: Pick<ReviewedTtsSegment, "takeId">,
  target?: TtsTaskTarget,
): boolean {
  return !target?.takeId || segment.takeId === target.takeId;
}

export function hasReviewedTtsTaskTarget(
  segments: Array<Pick<ReviewedTtsSegment, "segmentId" | "sourceRevision">>,
  target?: TtsTaskTarget,
): boolean {
  return Boolean(target && segments.some((segment) => matchesReviewedTtsTaskTarget(segment, target)));
}

const MAX_SEGMENT_CHARS = 280;

function newReviewIdentity(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

interface VoiceClipTarget {
  clipId: string;
  mediaId: string;
  /** 原媒体文件名，替换时沿用，保持时间线上的音频编号不变。 */
  mediaName: string;
  label: string;
}

function readLegacyPlaced(script: string, projectId: string = ttsWorkspaceId()): TtsPlacedMap {
  try {
    const raw = localStorage.getItem(sessionKey(script, projectId) + ":placed");
    return raw ? (JSON.parse(raw) as TtsPlacedMap) : {};
  } catch {
    return {};
  }
}

function formatClipTime(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

/** Split on authored paragraphs/sentence boundaries, keeping each audio take short. */
export function splitForReviewedTts(script: string): string[] {
  const paragraphs = script
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const result: string[] = [];
  for (const paragraph of paragraphs) {
    const sentences = paragraph.split(/(?<=[。！？!?；;…])\s*/).filter(Boolean);
    let current = "";
    for (const sentence of sentences.length ? sentences : [paragraph]) {
      const units = [...sentence];
      const pieces: string[] = [];
      while (units.length > MAX_SEGMENT_CHARS) pieces.push(units.splice(0, MAX_SEGMENT_CHARS).join(""));
      if (units.length) pieces.push(units.join(""));
      for (const piece of pieces) {
        if (current && [...current].length + [...piece].length > MAX_SEGMENT_CHARS) {
          result.push(current.trim());
          current = "";
        }
        current += piece;
      }
    }
    if (current.trim()) result.push(current.trim());
  }
  return result;
}

function legacySessionKey(): string {
  return `openreel-reviewed-tts:${ttsWorkspaceId()}`;
}

function sessionKey(script: string, projectId: string = ttsWorkspaceId()): string {
  // Keep each exact script's review state independently, so reviewing another
  // draft cannot overwrite marks that should return when the user reopens it.
  let hash = 0x811c9dc5;
  for (let index = 0; index < script.length; index += 1) {
    hash ^= script.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const namespace =
    projectId === ttsWorkspaceId()
      ? legacySessionKey()
      : `${legacySessionKey()}:project:${projectId}`;
  return `${namespace}:${(hash >>> 0).toString(16)}`;
}

function initialSegments(script: string): ReviewedTtsSegment[] {
  return splitForReviewedTts(script).map((text, index) => ({
    key: `${index}-${text.length}`,
    segmentId: newReviewIdentity(),
    sourceRevision: newReviewIdentity(),
    text,
    status: "idle",
    accepted: false,
    reviewStatus: "pending",
  }));
}

function readSession(script: string, projectId: string = ttsWorkspaceId()): ReviewedTtsSegment[] {
  try {
    const storageKey = sessionKey(script, projectId);
    const legacyRaw = projectId === ttsWorkspaceId() ? localStorage.getItem(legacySessionKey()) : null;
    const raw = localStorage.getItem(storageKey) ?? legacyRaw;
    const saved = JSON.parse(raw ?? "null") as { script?: string; segments?: Array<Partial<ReviewedTtsSegment>> } | null;
    if (saved?.script === script && Array.isArray(saved.segments)) {
      // Migrate sessions written before storage was namespaced per script.
      if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, JSON.stringify(saved));
      const segments = saved.segments.map((segment) => ({
        ...segment,
        segmentId: segment.segmentId || newReviewIdentity(),
        sourceRevision: segment.sourceRevision || newReviewIdentity(),
        key: segment.key || "",
        text: segment.text || "",
        status: segment.status || "idle",
        accepted: Boolean(segment.accepted),
        reviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
      })) as ReviewedTtsSegment[];
      if (segments.some((segment, index) =>
        segment.segmentId !== saved.segments?.[index]?.segmentId ||
        segment.sourceRevision !== saved.segments?.[index]?.sourceRevision
      )) {
        localStorage.setItem(storageKey, JSON.stringify({ script, segments }));
      }
      return restoreProjectTtsPointers(segments, projectId);
    }
  } catch {
    // Ignore damaged local state and start a fresh review session.
  }
  return restoreProjectTtsPointers(initialSegments(script), projectId);
}

function restoreProjectTtsPointers(
  segments: ReviewedTtsSegment[],
  projectId: string,
): ReviewedTtsSegment[] {
  const store = useProjectStore.getState();
  if (!store.hasOpenProject || store.project.id !== projectId) return segments;
  const ledger = store.project.aiStudio?.tts;
  if (!ledger) return segments;

  return segments.map((segment) => {
    const revision = ledger.segments.find(
      (item) =>
        item.segmentId === segment.segmentId &&
        item.sourceRevision === segment.sourceRevision,
    );
    const takeId = revision?.currentTakeId ?? segment.takeId;
    if (!revision || !takeId) return segment;
    const take = ledger.takes.find(
      (item) =>
        item.segmentId === segment.segmentId &&
        item.sourceRevision === segment.sourceRevision &&
        item.takeId === takeId,
    );
    if (!take) return segment;
    return {
      ...segment,
      takeId,
      jobId: take.jobId,
      uploadId: take.uploadId,
      url: take.url,
      durationSec: take.durationSec,
      status:
        take.reviewStatus !== "pending" || take.uploadId || take.url
          ? "done"
          : "queued",
      reviewStatus: take.reviewStatus,
      accepted: revision.acceptedTakeId === takeId && take.reviewStatus === "accepted",
      needsRegeneration: false,
      error: undefined,
    };
  });
}

export const ReviewedTtsSegments: React.FC<{
  script: string;
  projectId: string;
  voiceId: string;
  emotion: string;
  bgmMood?: string;
  focusedTarget?: TtsTaskTarget;
}> = ({ script, projectId, voiceId, emotion, bgmMood, focusedTarget }) => {
  const [segments, setSegments] = useState<ReviewedTtsSegment[]>(() => readSession(script, projectId));
  const [merged, setMerged] = useState<{ url: string; filename: string; durationSec: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placementRevision, setPlacementRevision] = useState(0);
  // 每一段已生成音频可以选择配音线上的任意片段作为替换目标（原位替换）。
  const [targets, setTargets] = useState<Record<string, string>>({});
  const tracks = useProjectStore((state) => state.project.timeline.tracks);
  const mediaItems = useProjectStore((state) => state.project.mediaLibrary.items);
  // The timeline clip metadata is saved with the project and is authoritative.
  const placed = useMemo(
    () => resolveTtsProjectPlacements(segments, tracks),
    [segments, tracks, placementRevision],
  );
  const voiceClipTargets = useMemo<VoiceClipTarget[]>(() => {
    const voiceTrack =
      tracks.find((track) => !track.locked && (track.role === "dialogue" || track.name === "配音")) ??
      tracks.find((track) => track.type === "audio" && track.clips.length > 0);
    if (!voiceTrack) return [];
    return [...voiceTrack.clips]
      .filter((clip) => Boolean(clip.mediaId))
      .sort((a, b) => a.startTime - b.startTime)
      .map((clip, position) => {
        const media = mediaItems.find((item) => item.id === clip.mediaId);
        return {
          clipId: String(clip.id),
          mediaId: clip.mediaId,
          mediaName: media?.name ?? "",
          label: `配音线第 ${position + 1} 段 · ${formatClipTime(clip.startTime)} · ${clip.duration.toFixed(1)}s${media?.name ? ` · ${media.name}` : ""}`,
        };
      });
  }, [tracks, mediaItems]);
  const segmentsRef = useRef(segments);
  const scriptRef = useRef(script);
  const projectIdRef = useRef(projectId);
  const focusedSegmentRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!focusedTarget || focusedTarget.type !== "tts-segment") return;
    if (hasReviewedTtsTaskTarget(segments, focusedTarget)) {
      focusedSegmentRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }, [focusedTarget, segments]);

  const saveProjectTake = (take: ProjectTtsTakeReference): boolean | undefined => {
    if (!take.segmentId.trim() || !take.sourceRevision.trim() || !take.takeId.trim() || !take.jobId.trim()) {
      return false;
    }
    const store = useProjectStore.getState();
    if (!store.hasOpenProject || store.project.id !== projectId) return undefined;
    const ledger = store.project.aiStudio?.tts;
    const currentRevision = ledger?.segments.find(
      (item) =>
        item.segmentId === take.segmentId &&
        item.sourceRevision === take.sourceRevision,
    );
    const existing = ledger?.takes.find(
      (item) =>
        item.segmentId === take.segmentId &&
        item.sourceRevision === take.sourceRevision &&
        item.takeId === take.takeId,
    );
    const expectedAcceptedTakeId =
      take.reviewStatus === "accepted"
        ? take.takeId
        : currentRevision?.acceptedTakeId === take.takeId
          ? undefined
          : currentRevision?.acceptedTakeId;
    if (
      currentRevision?.currentTakeId === take.takeId &&
      currentRevision.acceptedTakeId === expectedAcceptedTakeId &&
      existing?.jobId === take.jobId &&
      existing?.reviewStatus === take.reviewStatus &&
      existing?.uploadId === take.uploadId &&
      existing?.url === take.url &&
      existing?.durationSec === take.durationSec &&
      existing?.reviewedAt === take.reviewedAt
    ) {
      return true;
    }
    return store.updateProjectTtsState(projectId, (current) =>
      recordProjectTtsTake(current, take),
    );
  };

  const saveProjectLocalAsset = async (
    take: ProjectTtsTakeReference,
    mediaId: string,
    blob: Blob,
  ): Promise<boolean | undefined> => {
    if (!take.segmentId.trim() || !take.sourceRevision.trim() || !take.takeId.trim() || !take.jobId.trim()) {
      return false;
    }
    const beforeHash = useProjectStore.getState();
    if (!beforeHash.hasOpenProject || beforeHash.project.id !== projectId) return undefined;
    const sha256 = await sha256Blob(blob);
    const store = useProjectStore.getState();
    if (!store.hasOpenProject || store.project.id !== projectId) return undefined;
    return store.updateProjectTtsState(projectId, (current) =>
      recordProjectTtsLocalAsset(current, {
        take,
        mediaId,
        ...(sha256 ? { sha256 } : {}),
        byteSize: blob.size,
        mimeType: blob.type || "audio/mpeg",
        ...(take.durationSec !== undefined ? { durationSec: take.durationSec } : {}),
      }),
    );
  };

  const updateSegments = (next: ReviewedTtsSegment[]): void => {
    segmentsRef.current = next;
    setSegments(next);
    try {
      localStorage.setItem(
        sessionKey(scriptRef.current, projectIdRef.current),
        JSON.stringify({ script: scriptRef.current, segments: next }),
      );
    } catch {
      setError("浏览器无法保存分段审核进度；刷新页面可能丢失此进度。");
    }
  };

  useEffect(() => {
    scriptRef.current = script;
    projectIdRef.current = projectId;
    const restored = readSession(script, projectId);
    segmentsRef.current = restored;
    setSegments(restored);
    setMerged(null);
    setError(null);
    setTargets({});
    // The local session is scoped to the exact script; changing the script
    // never carries accepted takes or timeline mappings over to different narration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script, projectId]);

  // One-time additive migration: older projects may have a local placement map
  // but no identity fields on the corresponding timeline clip. Keep the legacy
  // map untouched and copy its identity into project-owned clip metadata.
  useEffect(() => {
    const legacyPlacements = readLegacyPlaced(script, projectId);
    const patches = resolveLegacyTtsPlacementPatches(segments, tracks, legacyPlacements);
    const store = useProjectStore.getState();
    for (const patch of patches) store.updateClipMetadata?.(patch.clipId, patch.metadata);
  }, [script, projectId, segments, tracks]);

  // 把每段的确认状态同步到配音线 clip 元数据，时间线据此区分绿色已确认/橙色待确认。
  useEffect(() => {
    for (const segment of segments) {
      if (segment.status !== "done") continue;
      const mapping = placed[segment.key];
      if (!mapping?.clipId) continue;
      // The resolver may expose a previous take as a placement target while a
      // fresh take has not yet been inserted/replaced. Never relabel that old
      // clip as the current take merely because its review state changed.
      if (!isCurrentTtsPlacement(mapping, segment)) continue;
      const store = useProjectStore.getState();
      if (typeof store.updateClipMetadata !== "function") continue;
      const clip = store.project.timeline.tracks
        .flatMap((track) => track.clips)
        .find((item) => String(item.id) === mapping.clipId);
      if (!clip) continue;
      const metadata = {
        ttsAccepted: segment.accepted,
        ttsReviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
        ttsSegmentId: segment.segmentId,
        ttsSourceRevision: segment.sourceRevision,
        ttsTakeId: segment.takeId,
        ttsJobId: segment.jobId,
      };
      if (Object.entries(metadata).every(([key, value]) => clip.metadata?.[key] === value)) continue;
      store.updateClipMetadata(mapping.clipId, metadata);
    }
  }, [segments, placed, tracks]);

  useEffect(() => {
    const ids = segments.filter((segment) => segment.jobId);
    if (!ids.length) return;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const updated = await Promise.all(ids.map(async (segment) => {
        try {
          return {
            key: segment.key,
            requestedJobId: segment.jobId!,
            requestedTakeId: segment.takeId,
            job: await getReviewedSegmentJob(segment.jobId!),
          };
        } catch {
          return null;
        }
      }));
      if (cancelled) return;
      const byKey = new Map(
        updated
          .filter((item): item is NonNullable<typeof item> => Boolean(item))
          .map((item) => [item.key, {
            requestedJobId: item.requestedJobId,
            requestedTakeId: item.requestedTakeId,
            job: item.job,
          }]),
      );
      const latest = segmentsRef.current.map((segment) => {
        const result = byKey.get(segment.key);
        // A poll started for an earlier take can finish after the user creates
        // a fresh take for this same segment. Never let that stale response
        // replace the current take's URL/status in the player.
        if (
          !result ||
          segment.jobId !== result.requestedJobId ||
          (segment.takeId && segment.takeId !== result.requestedTakeId) ||
          (segment.takeId && result.job.takeId && segment.takeId !== result.job.takeId)
        ) return segment;
        const { job } = result;
        return {
          ...segment,
          status: job.status,
          url: job.url,
          uploadId: job.uploadId,
          durationSec: job.durationSec,
          error: job.error,
          reviewStatus: job.reviewStatus ?? segment.reviewStatus ?? "pending",
          accepted: (job.reviewStatus ?? segment.reviewStatus) === "accepted",
        };
      });
      updateSegments(latest);
      for (const [key, result] of byKey) {
        if (result.job.status !== "done") continue;
        const segment = latest.find((item) => item.key === key);
        if (
          !segment?.takeId ||
          !segment.jobId ||
          segment.jobId !== result.requestedJobId ||
          segment.takeId !== result.requestedTakeId ||
          (result.job.takeId && segment.takeId !== result.job.takeId)
        ) continue;
        saveProjectTake({
          segmentId: segment.segmentId,
          sourceRevision: segment.sourceRevision,
          takeId: segment.takeId,
          jobId: segment.jobId,
          reviewStatus: segment.reviewStatus ?? "pending",
          ...(result.job.reviewedAt !== undefined ? { reviewedAt: result.job.reviewedAt } : {}),
          ...(result.job.uploadId ? { uploadId: result.job.uploadId } : {}),
          ...(result.job.url ? { url: result.job.url } : {}),
          ...(result.job.durationSec !== undefined ? { durationSec: result.job.durationSec } : {}),
        });
      }
    };
    void poll();
    const hasPendingJobs = ids.some((segment) => segment.status === "queued" || segment.status === "running");
    const timer = hasPendingJobs ? setInterval(() => void poll(), 2500) : undefined;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
    // Poll based on job IDs/status changes, not array identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments.map((segment) => `${segment.key}:${segment.jobId ?? ""}:${segment.status}`).join("|")]);

  const pendingCount = useMemo(
    () => segments.filter((segment) => segment.jobId && (segment.status === "queued" || segment.status === "running")).length,
    [segments],
  );
  const readyToMerge = segments.length > 0 && segments.every(
    (segment) => segment.status === "done" && segment.accepted && !segment.needsRegeneration,
  );
  const targetedSegments = segments.flatMap((segment, index) => {
    const clip = voiceClipTargets.find((item) => item.clipId === targets[segment.key]);
    if (!clip || segment.status !== "done" || !segment.url || !segment.accepted) return [];
    return [{ segment, index, clip }];
  });

  const generateOne = async (index: number): Promise<void> => {
    const segment = segmentsRef.current[index];
    if (!segment || !segment.text.trim()) return;
    setBusy(true);
    setError(null);
    setMerged(null);
    const takeId = newReviewIdentity();
    try {
      const job = await createReviewedSegmentJob({
        text: segment.text.trim(),
        projectId,
        voiceId,
        segmentId: segment.segmentId,
        sourceRevision: segment.sourceRevision,
        takeId,
        emotion,
        // Reviewed-segment takes must always be fresh audio. Reusing shared cache
        // can make a "new" take return stale bytes quickly.
        forceRegenerate: true,
        ...(bgmMood ? { bgmMood } : {}),
      });
      const next = [...segmentsRef.current];
      if (next[index]?.segmentId !== segment.segmentId || next[index]?.sourceRevision !== segment.sourceRevision) {
        toast.warning("口播段已变化", "本次任务已创建，但不会覆盖当前段落；请从任务中心查看该任务。");
        return;
      }
      next[index] = {
        ...next[index],
        jobId: job.id,
        takeId,
        status: "queued",
        accepted: false,
        reviewStatus: "pending",
        needsRegeneration: false,
        url: undefined,
        uploadId: undefined,
        error: undefined,
      };
      updateSegments(next);
      saveProjectTake({
        segmentId: segment.segmentId,
        sourceRevision: segment.sourceRevision,
        takeId,
        jobId: job.id,
        reviewStatus: "pending",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建分段配音任务失败");
    } finally {
      setBusy(false);
    }
  };

  const generateAll = async (): Promise<void> => {
    if (!segmentsRef.current.length || !voiceId) return;
    setBusy(true);
    setError(null);
    setMerged(null);
    try {
      // Requests are enqueued in script order; the server serializes all local
      // TTS work behind its shared GPU/CPU job queue.
      for (let index = 0; index < segmentsRef.current.length; index += 1) {
        const segment = segmentsRef.current[index];
        if (segment.jobId && segment.status === "done" && !segment.needsRegeneration) continue;
        if (!segment.text.trim()) continue;
        const takeId = newReviewIdentity();
        const job = await createReviewedSegmentJob({
          text: segment.text.trim(),
          projectId,
          voiceId,
          segmentId: segment.segmentId,
          sourceRevision: segment.sourceRevision,
          takeId,
          emotion,
          // Every reviewed-segment take is an explicit fresh regeneration.
          forceRegenerate: true,
          ...(bgmMood ? { bgmMood } : {}),
        });
        const next = [...segmentsRef.current];
        const latestIndex = next.findIndex(
          (item) => item.segmentId === segment.segmentId && item.sourceRevision === segment.sourceRevision,
        );
        if (latestIndex < 0) {
          toast.warning("口播段已变化", "本次任务已创建，但不会覆盖当前段落；请从任务中心查看该任务。");
          continue;
        }
        next[latestIndex] = {
          ...next[latestIndex],
          jobId: job.id,
          takeId,
          status: "queued",
          accepted: false,
          reviewStatus: "pending",
          needsRegeneration: false,
          url: undefined,
          uploadId: undefined,
          error: undefined,
        };
        updateSegments(next);
        saveProjectTake({
          segmentId: segment.segmentId,
          sourceRevision: segment.sourceRevision,
          takeId,
          jobId: job.id,
          reviewStatus: "pending",
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建分段配音任务失败");
    } finally {
      setBusy(false);
    }
  };

  const merge = async (): Promise<void> => {
    if (!readyToMerge) return;
    setBusy(true);
    setError(null);
    try {
      const result = await mergeReviewedSegments({
        projectId,
        jobIds: segments.map((segment) => segment.jobId!),
      });
      setMerged(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "合并分段音频失败");
    } finally {
      setBusy(false);
    }
  };

  const setReviewStatus = async (index: number, reviewStatus: "pending" | "accepted" | "rejected"): Promise<void> => {
    const segment = segmentsRef.current[index];
    if (!segment?.jobId || !segment.takeId || segment.status !== "done" || segment.needsRegeneration) return;
    setBusy(true);
    setError(null);
    try {
      const job = await reviewReviewedSegmentJob({
        id: segment.jobId,
        projectId,
        reviewStatus,
      });
      const latest = [...segmentsRef.current];
      const latestIndex = latest.findIndex((item) =>
        item.segmentId === segment.segmentId &&
        item.sourceRevision === segment.sourceRevision &&
        item.jobId === segment.jobId &&
        item.takeId === segment.takeId,
      );
      if (latestIndex < 0) return;
      const savedStatus = job.reviewStatus ?? reviewStatus;
      const savedTake: ProjectTtsTakeReference = {
        segmentId: segment.segmentId,
        sourceRevision: segment.sourceRevision,
        takeId: segment.takeId,
        jobId: segment.jobId,
        reviewStatus: savedStatus,
        ...(job.reviewedAt !== undefined ? { reviewedAt: job.reviewedAt } : {}),
        ...(job.uploadId ?? segment.uploadId ? { uploadId: job.uploadId ?? segment.uploadId } : {}),
        ...(job.url ?? segment.url ? { url: job.url ?? segment.url } : {}),
        ...((job.durationSec ?? segment.durationSec) !== undefined
          ? { durationSec: job.durationSec ?? segment.durationSec }
          : {}),
      };
      latest[latestIndex] = {
        ...latest[latestIndex],
        reviewStatus: savedStatus,
        accepted: savedStatus === "accepted",
        uploadId: savedTake.uploadId,
        url: savedTake.url,
        durationSec: savedTake.durationSec,
      };
      updateSegments(latest);
      if (saveProjectTake(savedTake) === false) {
        toast.warning("项目审核清单未更新", "服务端审核已保存，但当前项目未能保存 take 指针。");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "保存分段审核状态失败";
      setError(message);
      toast.error("审核状态未保存", message);
    } finally {
      setBusy(false);
    }
  };

  /** 把全部已生成段按编号顺序插入一条「配音」音频轨道（只插音频，不动画面）。 */
  const placeAllOnTimeline = async (): Promise<void> => {
    const currentSegments = segmentsRef.current;
    const doneSegments = currentSegments.filter(
      (segment) => segment.status === "done" && Boolean(segment.jobId || segment.url),
    );
    if (!doneSegments.length) return;
    setBusy(true);
    setError(null);
    try {
      // 服务端只负责返回仍可用的任务映射；任一任务过期/丢失不再阻断整批插入。
      const jobIds = doneSegments
        .map((segment) => segment.jobId)
        .filter((id): id is string => Boolean(id));
      let mapped: Awaited<ReturnType<typeof mapReviewedSegmentsToTimeline>> = { segments: [], skipped: [] };
      let mapError: string | null = null;
      if (jobIds.length > 0) {
        try {
          mapped = await mapReviewedSegmentsToTimeline({ projectId, jobIds });
        } catch (err) {
          mapError = err instanceof Error ? err.message : "服务端分段映射失败";
        }
      }
      const serverSkipped = new Map(
        (mapped.skipped ?? []).map((item) => [item.jobId, item.reason] as const),
      );

      // 先找现有「配音」音频轨；无则新建一条。创建后按新增 track id 精确取回。
      const store = useProjectStore.getState();
      let voiceTrack = store.project.timeline.tracks.find(
        (track) => !track.locked && (track.role === "dialogue" || track.name === "配音"),
      );
      if (!voiceTrack) {
        const beforeTrackIds = new Set(store.project.timeline.tracks.map((track) => track.id));
        const created = await useProjectStore
          .getState()
          .addTrack("audio", 0, { role: "dialogue", name: "配音" });
        if (!created.success) throw new Error(created.error?.message ?? "无法创建配音轨道。");
        voiceTrack = useProjectStore
          .getState()
          .project.timeline.tracks.find((track) => !beforeTrackIds.has(track.id));
      }
      if (!voiceTrack) throw new Error("无法找到配音轨道。");
      const voiceTrackId = voiceTrack.id;

      const nextPlaced: TtsPlacedMap = { ...placed };
      const skipped: Array<{ index: number; reason: string }> = [];
      let cursor = 0;
      let insertedCount = 0;
      let keptCount = 0;
      for (let index = 0; index < currentSegments.length; index += 1) {
        const segment = currentSegments[index];
        if (segment.status !== "done" || (!segment.jobId && !segment.url)) continue;
        if (!segment.takeId || !segment.jobId) {
          skipped.push({ index, reason: "该旧分段缺少可核验的 take/job 身份；请重新生成后再插入，以便安全追踪资产。" });
          continue;
        }
        const entry = segment.jobId
          ? mapped.segments.find((item) => item.jobId === segment.jobId)
          : undefined;
        const urls = [entry?.url, segment.url].filter(
          (url, position, list): url is string => Boolean(url) && list.indexOf(url) === position,
        );

        // 只有映射对应的 clip 仍在配音线上时才跳过；时间线被清空/替换后旧映射自动失效并重新插入。
        const liveTrack = useProjectStore
          .getState()
          .project.timeline.tracks.find((track) => track.id === voiceTrackId);
        const existing = nextPlaced[segment.key];
        const liveClip = existing
          ? liveTrack?.clips.find(
              (clip) =>
                (existing.clipId && String(clip.id) === existing.clipId) ||
                clip.mediaId === existing.mediaId,
            )
          : undefined;
        if (existing && liveClip && isCurrentTtsPlacement(existing, segment)) {
          nextPlaced[segment.key] = {
            mediaId: liveClip.mediaId,
            clipId: String(liveClip.id),
            takeId: segment.takeId,
            jobId: segment.jobId,
          };
          keptCount += 1;
          cursor += Math.max(0, liveClip.duration, entry?.durationSec ?? 0);
          continue;
        }
        if (existing && liveClip) {
          skipped.push({ index, reason: "该段已有旧 take 在配音线上；审核新 take 后请使用「替换该段」或选择替换位置。" });
          cursor += Math.max(0, liveClip.duration, entry?.durationSec ?? 0);
          continue;
        }
        if (!urls.length) {
          skipped.push({
            index,
            reason:
              (segment.jobId ? serverSkipped.get(segment.jobId) : undefined) ??
              mapError ??
              "服务端没有该分段的音频记录",
          });
          continue;
        }
        if (existing) delete nextPlaced[segment.key];

        try {
          let blob: Blob | null = null;
          let fetchError = "";
          for (const url of urls) {
            try {
              const response = await fetch(resolveServerUrl(url));
              if (!response.ok) {
                fetchError = `HTTP ${response.status}`;
                continue;
              }
              blob = await response.blob();
              break;
            } catch (err) {
              fetchError = err instanceof Error ? err.message : "网络错误";
            }
          }
          if (!blob) {
            skipped.push({
              index,
              reason:
                (segment.jobId ? serverSkipped.get(segment.jobId) : undefined) ??
                `音频文件不可用（${fetchError || "读取失败"}）`,
            });
            continue;
          }
          const beforeMediaIds = new Set(
            useProjectStore.getState().project.mediaLibrary.items.map((item) => item.id),
          );
          const file = new File([blob], `第 ${index + 1} 段配音.mp3`, {
            type: blob.type || "audio/mpeg",
            lastModified: Date.now(),
          });
          const importResult = await useProjectStore.getState().importMedia(file);
          if (!importResult.success) {
            throw new Error(importResult.error?.message ?? `无法导入第 ${index + 1} 段音频。`);
          }
          const mediaItem = useProjectStore
            .getState()
            .project.mediaLibrary.items.find((item) => !beforeMediaIds.has(item.id));
          if (!mediaItem) throw new Error(`导入后找不到第 ${index + 1} 段音频。`);
          const projectAssetWrite = await saveProjectLocalAsset(
            {
              segmentId: segment.segmentId,
              sourceRevision: segment.sourceRevision,
              takeId: segment.takeId,
              jobId: segment.jobId,
              reviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
              ...(segment.uploadId ? { uploadId: segment.uploadId } : {}),
              ...(segment.url ? { url: segment.url } : {}),
              ...(segment.durationSec !== undefined ? { durationSec: segment.durationSec } : {}),
            },
            mediaItem.id,
            blob,
          );
          if (projectAssetWrite === false) {
            throw new Error(`第 ${index + 1} 段已导入项目，但 TTS 媒资清单未保存；请保留该素材并稍后重试。`);
          }
          const addResult = await useProjectStore
            .getState()
            .addClip(voiceTrackId, mediaItem.id, cursor, {
              ttsAccepted: segment.accepted,
              ttsReviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
              ttsSegmentId: segment.segmentId,
              ttsSourceRevision: segment.sourceRevision,
              ttsTakeId: segment.takeId,
              ttsJobId: segment.jobId,
            });
          if (!addResult.success) {
            throw new Error(addResult.error?.message ?? `无法将第 ${index + 1} 段放入配音轨道。`);
          }
          // addClip 成功后在 store 中找刚放置的 clip（按轨道+媒体+时间匹配）。
          const placedClip = useProjectStore
            .getState()
            .project.timeline.tracks.find((track) => track.id === voiceTrackId)
            ?.clips.find(
              (clip) => clip.mediaId === mediaItem.id && Math.abs(clip.startTime - cursor) < 0.001,
            );
          nextPlaced[segment.key] = {
            mediaId: mediaItem.id,
            clipId: String(placedClip?.id ?? ""),
            takeId: segment.takeId,
            jobId: segment.jobId,
          };
          insertedCount += 1;
          const duration = Math.max(
            entry?.durationSec ?? 0,
            segment.durationSec ?? 0,
            placedClip?.duration ?? 0,
          );
          cursor += duration > 0 ? duration : 5;
        } catch (err) {
          skipped.push({
            index,
            reason: err instanceof Error ? err.message : "插入该分段失败",
          });
        }
      }
      const skippedLabels = skipped
        .map((item) => `第 ${item.index + 1} 段`)
        .join("、");
      if (insertedCount > 0 && skipped.length === 0) {
        toast.success(`已插入 ${insertedCount} 段配音到配音线`);
      } else if (insertedCount > 0) {
        const message = `已插入 ${insertedCount} 段配音；${skipped.length} 段未插入：${skippedLabels}（${skipped[0]?.reason ?? "音频不可用"}）。可重新生成这些段后再点「重新插入未放置的段到配音线」。`;
        setError(message);
        toast.warning("部分分段未插入配音线", message);
      } else if (keptCount > 0 && skipped.length === 0) {
        toast.info("配音线已包含全部分段，无需重复插入");
      } else if (keptCount > 0) {
        const message = `配音线已包含 ${keptCount} 段；${skipped.length} 段未插入：${skippedLabels}（${skipped[0]?.reason ?? "音频不可用"}）。`;
        setError(message);
        toast.warning("部分分段未插入配音线", message);
      } else {
        const message = `没有可插入的分段音频${skipped.length ? `：${skippedLabels}（${skipped[0]?.reason ?? "音频不可用"}）` : mapError ? `（${mapError}）` : ""}`;
        setError(message);
        toast.error("插入配音线失败", message);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "插入配音线失败";
      setError(message);
      toast.error("插入配音线失败", message);
    } finally {
      setPlacementRevision((revision) => revision + 1);
      setBusy(false);
    }
  };

  /** 用该段已生成音频替换配音线上某个 clip 的媒体资产（位置不变，时长跟随新音频）。 */
  const applySegmentAudioToClip = async (
    index: number,
    target: { mediaId: string; clipId: string; mediaName?: string },
    nextPlaced: TtsPlacedMap,
  ): Promise<void> => {
    const segment = segmentsRef.current[index];
    if (
      !segment ||
      segment.status !== "done" ||
      !segment.url ||
      !segment.accepted ||
      !segment.takeId ||
      !segment.jobId
    ) {
      throw new Error(`第 ${index + 1} 段需先审核通过，才能替换配音线音频。`);
    }
    const response = await fetch(resolveServerUrl(segment.url));
    if (!response.ok) throw new Error(`读取第 ${index + 1} 段新音频失败 (${response.status})`);
    const blob = await response.blob();
    // 沿用原配音线片段文件名，替换后时间线上的音频编号保持不变。
    const fileName = target.mediaName?.trim() || `第 ${index + 1} 段配音.mp3`;
    const file = new File([blob], fileName, {
      type: blob.type || "audio/mpeg",
      lastModified: Date.now(),
    });
    const replaceResult = await useProjectStore.getState().replaceMediaAsset(target.mediaId, file);
    if (!replaceResult.success) throw new Error(replaceResult.error?.message ?? `无法替换第 ${index + 1} 段音频。`);
    // 新音频可能比旧音频长/短：同步该 clip 的时长，避免长音频被旧时长截断。
    const replacedMedia = useProjectStore
      .getState()
      .project.mediaLibrary.items.find((item) => item.id === target.mediaId);
    const manifestWrite = await saveProjectLocalAsset(
      {
        segmentId: segment.segmentId,
        sourceRevision: segment.sourceRevision,
        takeId: segment.takeId,
        jobId: segment.jobId,
        reviewStatus: segment.reviewStatus ?? "accepted",
        ...(segment.uploadId ? { uploadId: segment.uploadId } : {}),
        ...(segment.url ? { url: segment.url } : {}),
        ...(segment.durationSec !== undefined ? { durationSec: segment.durationSec } : {}),
      },
      target.mediaId,
      blob,
    );
    if (manifestWrite === false) {
      throw new Error("配音已替换，但 TTS 媒资清单未保存；请保留该素材并稍后重试。");
    }
    const nextDuration = replacedMedia?.metadata.duration ?? 0;
    if (nextDuration > 0 && typeof useProjectStore.getState().trimClip === "function") {
      await useProjectStore.getState().trimClip(target.clipId, 0, nextDuration);
    }
    if (typeof useProjectStore.getState().updateClipMetadata === "function") {
      useProjectStore
        .getState()
        .updateClipMetadata(target.clipId, {
          ttsAccepted: segment.accepted,
          ttsReviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
          ttsSegmentId: segment.segmentId,
          ttsSourceRevision: segment.sourceRevision,
          ttsTakeId: segment.takeId,
          ttsJobId: segment.jobId,
        });
    }
    setPlacementRevision((revision) => revision + 1);
    nextPlaced[segment.key] = {
      mediaId: target.mediaId,
      clipId: String(target.clipId ?? ""),
      takeId: segment.takeId,
      jobId: segment.jobId,
    };
  };

  /** 用重新生成并通过的音频替换配音线上该段对应 clip 的媒体资产（位置不变）。 */
  const replacePlacedSegment = async (index: number): Promise<void> => {
    const segment = segmentsRef.current[index];
    const existing = segment ? placed[segment.key] : undefined;
    if (!segment || segment.status !== "done" || !segment.url || !segment.accepted || !existing?.mediaId) return;
    setBusy(true);
    setError(null);
    try {
      const nextPlaced: TtsPlacedMap = { ...placed };
      const liveTarget =
        voiceClipTargets.find((item) => item.clipId === existing.clipId) ??
        voiceClipTargets.find((item) => item.mediaId === existing.mediaId);
      await applySegmentAudioToClip(index, liveTarget ?? existing, nextPlaced);
    } catch (err) {
      setError(err instanceof Error ? err.message : "替换配音线音频失败");
    } finally {
      setBusy(false);
    }
  };

  /** 把该段音频替换到用户指定的配音线片段位置。 */
  const replaceAtSelectedPosition = async (index: number): Promise<void> => {
    const segment = segmentsRef.current[index];
    const clip = segment ? voiceClipTargets.find((item) => item.clipId === targets[segment.key]) : undefined;
    if (!segment || !clip) {
      setError("请先选择要替换的配音线位置。");
      return;
    }
    if (!segment.accepted) {
      setError("请先审核通过该段，再替换配音线音频。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const nextPlaced = { ...placed };
      await applySegmentAudioToClip(index, clip, nextPlaced);
      setTargets((prev) => {
        const next = { ...prev };
        delete next[segment.key];
        return next;
      });
      toast.success(`第 ${index + 1} 段已替换到所选配音线位置`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "替换配音线音频失败");
    } finally {
      setBusy(false);
    }
  };

  /** 批量：把已指定目标位置的所有已生成段替换到各自位置。 */
  const replaceAllAtSelectedPositions = async (): Promise<void> => {
    if (!targetedSegments.length) return;
    setBusy(true);
    setError(null);
    const nextPlaced = { ...placed };
    const replacedKeys: string[] = [];
    let firstError: string | null = null;
    for (const item of targetedSegments) {
      try {
        await applySegmentAudioToClip(item.index, item.clip, nextPlaced);
        replacedKeys.push(item.segment.key);
      } catch (err) {
        if (!firstError) firstError = err instanceof Error ? err.message : "替换配音线音频失败";
      }
    }
    if (replacedKeys.length > 0) {
      setTargets((prev) => {
        const next = { ...prev };
        for (const key of replacedKeys) delete next[key];
        return next;
      });
    }
    if (firstError) setError(firstError);
    else if (replacedKeys.length > 0) toast.success(`已按指定位置替换 ${replacedKeys.length} 段配音音频`);
    setBusy(false);
  };

  if (!script.trim()) return null;

  return (
    <section className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-2.5" aria-label="分段试听与审核">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-[11px] font-semibold text-fg">分段试听与审核</div>
          <div className="text-[9px] text-fg-2">逐段试听并在服务端保存确认/问题标记；刷新后从当前项目任务恢复。所有段确认后再手动合并。</div>
        </div>
        <Volume2 size={14} className="shrink-0 text-primary" aria-hidden />
      </div>
      <p className="rounded border border-primary/20 bg-bg-1/60 px-2 py-1.5 text-[9px] leading-relaxed text-fg-2">
        有问题的段也可以先「全部插入配音线」保留编号；再点顶部「新增」开启全新会话，只粘贴问题文本重新生成，生成后选择目标位置点「替换到所选位置」，原片段编号与位置保持不变。
      </p>
      <div className="flex items-center justify-between gap-2 text-[9px] text-fg-2">
        <span>{segments.length} 段 · 已确认 {segments.filter((segment) => segment.accepted).length}/{segments.length}</span>
        {pendingCount > 0 && <span>排队/生成中 {pendingCount} 段</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[9px] text-fg-2" aria-label="分段状态颜色说明">
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm border border-emerald-500 bg-emerald-500/70" aria-hidden />
          绿色：已确认
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm border border-amber-500 bg-amber-500/70" aria-hidden />
          橙色：已生成待确认
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm border border-border bg-bg-1" aria-hidden />
          灰色：未生成 / 已修改
        </span>
      </div>
      {segments.length > 0 && (
        <button
          type="button"
          className="w-full rounded-md bg-primary px-3 py-2 text-[10px] font-medium text-white disabled:opacity-50"
          onClick={() => void generateAll()}
          disabled={busy || !voiceId || pendingCount > 0 || segments.every((segment) => segment.jobId && segment.status === "done" && !segment.needsRegeneration)}
        >
          {busy ? "提交中…" : segments.some((segment) => segment.jobId) ? "生成未完成 / 已修改的段落" : "开始分段生成语音"}
        </button>
      )}
      {segments.some((segment) => segment.status === "done" && segment.jobId) && (
        <button
          type="button"
          className="w-full rounded-md border border-primary/40 px-3 py-2 text-[10px] font-medium text-primary disabled:opacity-50"
          onClick={() => void placeAllOnTimeline()}
          disabled={busy || pendingCount > 0}
        >
          {busy ? "插入中…" : Object.keys(placed).length > 0 ? "重新插入未放置的段到配音线" : "全部插入配音线（只插音频）"}
        </button>
      )}
      {targetedSegments.length > 0 && (
        <button
          type="button"
          className="w-full rounded-md border border-amber-500/50 px-3 py-2 text-[10px] font-medium text-amber-400 disabled:opacity-50"
          onClick={() => void replaceAllAtSelectedPositions()}
          disabled={busy || pendingCount > 0}
        >
          {busy ? "替换中…" : `全部替换到指定位置（${targetedSegments.length} 段）`}
        </button>
      )}
      {focusedTarget?.type === "tts-segment" && !hasReviewedTtsTaskTarget(segments, focusedTarget) ? (
        <p className="rounded border border-amber-500/40 bg-amber-500/5 px-2 py-1.5 text-[9px] text-amber-300" role="status">
          已定位到配音任务；当前口播稿没有匹配的段落或文本版本，因此未跳转到其他段。
        </p>
      ) : null}
      <div className="max-h-[34vh] space-y-2 overflow-y-auto pr-0.5">
        {segments.map((segment, index) => {
          const targetSegment = matchesReviewedTtsTaskTarget(segment, focusedTarget);
          const targetTakeMatches = matchesReviewedTtsTaskTake(segment, focusedTarget);
          const reviewStatus = segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending");
          const cardColorClass = reviewStatus === "accepted"
            ? "border-emerald-500/70 bg-emerald-500/10"
            : reviewStatus === "rejected"
              ? "border-red-500/60 bg-red-500/10"
              : segment.status === "done"
                ? "border-amber-500/60 bg-amber-500/10"
              : "border-border/70 bg-bg-1";
          return (
          <article
            key={segment.key}
            data-segment-id={segment.segmentId}
            data-source-revision={segment.sourceRevision}
            data-take-id={segment.takeId}
            data-task-target={targetSegment ? "true" : undefined}
            ref={targetSegment ? (element) => { focusedSegmentRef.current = element; } : undefined}
            data-review-state={segment.status === "done" ? reviewStatus : "idle"}
            className={`space-y-1.5 rounded border p-2 transition-colors ${cardColorClass} ${
              targetSegment ? "ring-2 ring-accent" : ""
            }`}
          >
            {targetSegment ? (
              <p className="text-[9px] font-medium text-accent" role="status">
                已定位到此段
                {focusedTarget?.takeId
                  ? targetTakeMatches
                    ? ` · take ${focusedTarget.takeId}`
                    : ` · 任务 take ${focusedTarget.takeId} 不在当前段版本中`
                  : ""}
              </p>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-medium text-fg">第 {index + 1} 段 · {segment.status === "done" ? "已生成" : segment.status === "running" ? "生成中" : segment.status === "queued" ? "排队中" : segment.status === "failed" ? "失败" : "待生成"}</span>
              {reviewStatus === "accepted" ? (
                <span className="inline-flex items-center gap-1 text-[9px] text-green-400"><Check size={11} aria-hidden />已确认</span>
              ) : reviewStatus === "rejected" && segment.status === "done" ? (
                <span className="text-[9px] text-red-400">需重做</span>
              ) : segment.status === "done" ? (
                <span className="text-[9px] text-amber-400">待确认</span>
              ) : null}
            </div>
            <textarea
              aria-label={`第 ${index + 1} 段口播文本`}
              value={segment.text}
              rows={Math.min(5, Math.max(2, Math.ceil([...segment.text].length / 70)))}
              onChange={(event) => {
                const next = [...segmentsRef.current];
                next[index] = {
                  ...next[index],
                  text: event.target.value,
                  sourceRevision: newReviewIdentity(),
                  accepted: false,
                  reviewStatus: "pending",
                  needsRegeneration: true,
                };
                updateSegments(next);
                setMerged(null);
              }}
              className="w-full resize-y rounded border border-border bg-bg-2 px-2 py-1.5 text-[10px] leading-relaxed text-fg"
            />
            {segment.url && segment.status === "done" && (
              <audio className="h-8 w-full" controls preload="none" src={resolveServerUrl(segment.url)} aria-label={`试听第 ${index + 1} 段音频（对应上方文字）`} />
            )}
            {segment.status === "done" && segment.url && (
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  aria-label={`第 ${index + 1} 段替换目标（配音线片段）`}
                  value={targets[segment.key] ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    setTargets((prev) => ({ ...prev, [segment.key]: value }));
                  }}
                  disabled={busy || !segment.accepted}
                  className="min-w-0 flex-1 rounded border border-border bg-bg-2 px-1.5 py-1 text-[9px] text-fg"
                >
                  <option value="">
                    {!segment.accepted
                      ? "请先审核通过，再选择替换位置"
                      : voiceClipTargets.length
                        ? "选择配音线上的替换位置…"
                        : "配音线上暂无可替换片段"}
                  </option>
                  {voiceClipTargets.map((clip) => (
                    <option key={clip.clipId} value={clip.clipId}>{clip.label}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded border border-primary/50 px-2 py-1 text-[9px] font-medium text-primary disabled:opacity-50"
                  disabled={busy || !segment.accepted || !targets[segment.key]}
                  onClick={() => void replaceAtSelectedPosition(index)}
                >
                  <RefreshCw size={10} aria-hidden />替换到所选位置
                </button>
              </div>
            )}
            {segment.error && <p className="text-[9px] text-red-400">{segment.error}</p>}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[9px] text-fg disabled:opacity-50"
                disabled={busy || !segment.text.trim() || segment.status === "queued" || segment.status === "running"}
                onClick={() => void generateOne(index)}
              >
                {segment.status === "failed" || segment.needsRegeneration ? <RefreshCw size={10} aria-hidden /> : <Volume2 size={10} aria-hidden />}
                {segment.jobId ? "按这段文字重新生成语音" : "按这段文字生成语音"}
              </button>
              <button
                type="button"
                aria-pressed={reviewStatus === "accepted"}
                aria-label={`第 ${index + 1} 段${reviewStatus === "accepted" ? "已确认，点击取消确认" : "未确认，点击确认"}`}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[9px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 disabled:opacity-50 ${
                  reviewStatus === "accepted"
                    ? "border-emerald-500 bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-500/30"
                    : "border-border bg-bg-1 text-fg hover:bg-bg-2"
                }`}
                disabled={busy || segment.status !== "done" || Boolean(segment.needsRegeneration)}
                onClick={() => void setReviewStatus(index, reviewStatus === "accepted" ? "pending" : "accepted")}
              >
                <Check size={10} aria-hidden />{reviewStatus === "accepted" ? "已确认 · 取消确认" : "这段可以"}
              </button>
              <button
                type="button"
                aria-pressed={reviewStatus === "rejected"}
                aria-label={`第 ${index + 1} 段${reviewStatus === "rejected" ? "已标记有问题，点击取消标记" : "标记有问题"}`}
                className={`inline-flex items-center rounded border px-2 py-1 text-[9px] disabled:opacity-50 ${
                  reviewStatus === "rejected"
                    ? "border-red-500 bg-red-600 text-white"
                    : "border-border bg-bg-1 text-fg hover:bg-bg-2"
                }`}
                disabled={busy || segment.status !== "done" || Boolean(segment.needsRegeneration)}
                onClick={() => void setReviewStatus(index, reviewStatus === "rejected" ? "pending" : "rejected")}
              >
                {reviewStatus === "rejected" ? "已标记有问题 · 取消" : "有问题"}
              </button>
              {segment.status === "queued" || segment.status === "running" ? <Loader2 size={12} className="animate-spin text-primary" aria-label="语音生成中" /> : null}
              {placed[segment.key]?.mediaId && segment.status === "done" && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 px-2 py-1 text-[9px] text-amber-400 disabled:opacity-50"
                  disabled={busy || !segment.accepted}
                  onClick={() => void replacePlacedSegment(index)}
                >
                  <RefreshCw size={10} aria-hidden />替换该段（配音线位置不变）
                </button>
              )}
            </div>
          </article>
          );
        })}
      </div>
      {segments.length > 0 && (
        <button
          type="button"
          className="w-full rounded-md border border-primary/40 px-3 py-2 text-[10px] font-medium text-primary disabled:opacity-50"
          disabled={!readyToMerge || busy}
          onClick={() => void merge()}
        >
          {busy && readyToMerge ? "正在合成…" : readyToMerge ? "全部审核通过 · 配音线合成导出 MP3" : "确认每一段后即可合成导出 MP3"}
        </button>
      )}
      {merged && (
        <div className="space-y-1 rounded border border-green-500/30 bg-green-500/5 p-2 text-[10px]">
          <p className="text-green-400">已合成配音线 MP3（{Math.round(merged.durationSec)} 秒）。不会自动加入时间线或发布。</p>
          <audio className="h-8 w-full" controls preload="none" src={resolveServerUrl(merged.url)} aria-label="试听合并后的 MP3" />
          <a className="inline-block text-primary underline" href={resolveServerUrl(merged.url)} download={merged.filename}>下载完整 MP3</a>
        </div>
      )}
      {error && <p role="alert" className="text-[9px] text-red-400">{error}</p>}
    </section>
  );
};

export default ReviewedTtsSegments;
