export interface TtsPlacementSegment {
  key: string;
  segmentId: string;
  sourceRevision: string;
  takeId?: string;
  jobId?: string;
  accepted: boolean;
  reviewStatus?: "pending" | "accepted" | "rejected";
}

export interface TtsProjectClip {
  id: string | number;
  mediaId: string;
  startTime: number;
  duration?: number;
  metadata?: Record<string, unknown>;
}

export interface TtsProjectTrack {
  clips: TtsProjectClip[];
}

export interface TtsPlacedReference {
  mediaId: string;
  clipId: string;
  takeId?: string;
  jobId?: string;
}

export type TtsPlacedMap = Record<string, TtsPlacedReference>;

export interface LegacyTtsPlacement {
  mediaId: string;
  clipId: string;
}

export interface LegacyTtsPlacementPatch {
  clipId: string;
  metadata: Record<string, unknown>;
}

/**
 * Timeline clip metadata is the durable source of truth for placed TTS takes.
 * The legacy localStorage map is accepted only to migrate clips created before
 * the identity metadata was added.
 */
export function resolveTtsProjectPlacements(
  segments: readonly TtsPlacementSegment[],
  tracks: readonly TtsProjectTrack[],
): TtsPlacedMap {
  const clips = tracks.flatMap((track) => track.clips);
  const result: TtsPlacedMap = {};

  for (const segment of segments) {
    const candidates = clips.filter((clip) =>
      clip.metadata?.ttsSegmentId === segment.segmentId &&
      clip.metadata?.ttsSourceRevision === segment.sourceRevision,
    );
    if (!candidates.length) continue;

    candidates.sort((left, right) => {
      const leftMatchesTake =
        Boolean(segment.takeId) &&
        left.metadata?.ttsTakeId === segment.takeId &&
        left.metadata?.ttsJobId === segment.jobId;
      const rightMatchesTake =
        Boolean(segment.takeId) &&
        right.metadata?.ttsTakeId === segment.takeId &&
        right.metadata?.ttsJobId === segment.jobId;
      if (leftMatchesTake !== rightMatchesTake) return leftMatchesTake ? 1 : -1;
      return left.startTime - right.startTime;
    });
    const clip = candidates[candidates.length - 1];
    result[segment.key] = {
      mediaId: clip.mediaId,
      clipId: String(clip.id),
      ...(typeof clip.metadata?.ttsTakeId === "string" ? { takeId: clip.metadata.ttsTakeId } : {}),
      ...(typeof clip.metadata?.ttsJobId === "string" ? { jobId: clip.metadata.ttsJobId } : {}),
    };
  }

  return result;
}

export function isCurrentTtsPlacement(
  placement: TtsPlacedReference | undefined,
  segment: Pick<TtsPlacementSegment, "takeId" | "jobId">,
): boolean {
  if (!placement) return false;
  return placement.takeId === segment.takeId && placement.jobId === segment.jobId;
}

export function resolveLegacyTtsPlacementPatches(
  segments: readonly TtsPlacementSegment[],
  tracks: readonly TtsProjectTrack[],
  legacyPlacements: Readonly<Record<string, LegacyTtsPlacement>>,
): LegacyTtsPlacementPatch[] {
  const clips = tracks.flatMap((track) => track.clips);
  const patches: LegacyTtsPlacementPatch[] = [];

  for (const segment of segments) {
    const legacy = legacyPlacements[segment.key];
    if (
      !legacy ||
      typeof legacy.clipId !== "string" ||
      typeof legacy.mediaId !== "string"
    ) continue;
    const clipById = clips.find((item) => String(item.id) === legacy.clipId);
    if (clipById && clipById.mediaId !== legacy.mediaId) continue;
    const mediaMatches = clipById ? [] : clips.filter((item) => item.mediaId === legacy.mediaId);
    const clip = clipById ?? (mediaMatches.length === 1 ? mediaMatches[0] : undefined);
    if (!clip || !clip.mediaId) continue;

    const existingSegmentId = clip.metadata?.ttsSegmentId;
    const existingRevision = clip.metadata?.ttsSourceRevision;
    if (typeof existingSegmentId === "string" && existingSegmentId !== segment.segmentId) continue;
    if (typeof existingRevision === "string" && existingRevision !== segment.sourceRevision) continue;

    const metadata = {
      ttsAccepted: segment.accepted,
      ttsReviewStatus: segment.reviewStatus ?? (segment.accepted ? "accepted" : "pending"),
      ttsSegmentId: segment.segmentId,
      ttsSourceRevision: segment.sourceRevision,
      ttsTakeId: segment.takeId,
      ttsJobId: segment.jobId,
    };
    if (Object.entries(metadata).every(([key, value]) => clip.metadata?.[key] === value)) continue;

    patches.push({ clipId: String(clip.id), metadata });
  }

  return patches;
}
