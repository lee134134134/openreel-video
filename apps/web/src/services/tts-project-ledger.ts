import type {
  MediaItem,
  ProjectTtsAssetManifestEntry,
  ProjectTtsState,
  ProjectTtsTakeReference,
} from "../../../../packages/core/src/types/project";

export type ProjectTtsTakeInput = ProjectTtsTakeReference;

export function emptyProjectTtsState(): ProjectTtsState {
  return { version: 1, segments: [], takes: [], assets: [] };
}

export function projectTtsAssetId(takeId: string): string {
  return `tts:${takeId}`;
}

function sameRevision(
  left: Pick<ProjectTtsTakeReference, "segmentId" | "sourceRevision">,
  right: Pick<ProjectTtsTakeReference, "segmentId" | "sourceRevision">,
): boolean {
  return left.segmentId === right.segmentId && left.sourceRevision === right.sourceRevision;
}

export function recordProjectTtsTake(
  current: ProjectTtsState | undefined,
  take: ProjectTtsTakeInput,
): ProjectTtsState {
  const state = current ?? emptyProjectTtsState();
  const takes = [
    ...state.takes.filter((item) =>
      item.segmentId !== take.segmentId ||
      item.sourceRevision !== take.sourceRevision ||
      item.takeId !== take.takeId,
    ),
    take,
  ];
  const previousSegment = state.segments.find((item) => sameRevision(item, take));
  const acceptedTakeId =
    take.reviewStatus === "accepted"
      ? take.takeId
      : previousSegment?.acceptedTakeId === take.takeId
        ? undefined
        : previousSegment?.acceptedTakeId;
  const segments = [
    ...state.segments.filter((item) => !sameRevision(item, take)),
    {
      segmentId: take.segmentId,
      sourceRevision: take.sourceRevision,
      currentTakeId: take.takeId,
      acceptedTakeId,
      updatedAt: take.reviewedAt ?? Date.now(),
    },
  ];

  const assetId = projectTtsAssetId(take.takeId);
  const existingAsset = state.assets.find((item) => item.assetId === assetId);
  const assets =
    take.uploadId || take.url || take.durationSec !== undefined || existingAsset
      ? [
          ...state.assets.filter((item) => item.assetId !== assetId),
          {
            ...existingAsset,
            assetId,
            segmentId: take.segmentId,
            sourceRevision: take.sourceRevision,
            takeId: take.takeId,
            jobId: take.jobId,
            ...(take.uploadId ? { uploadId: take.uploadId } : {}),
            ...(take.durationSec !== undefined ? { durationSec: take.durationSec } : {}),
            updatedAt: take.reviewedAt ?? Date.now(),
          },
        ]
      : state.assets;

  return { version: 1, segments, takes, assets };
}

export function recordProjectTtsLocalAsset(
  current: ProjectTtsState | undefined,
  input: {
    take: ProjectTtsTakeReference;
    mediaId: string;
    sha256?: string;
    byteSize: number;
    mimeType: string;
    durationSec?: number;
    updatedAt?: number;
  },
): ProjectTtsState {
  const state = current ?? emptyProjectTtsState();
  const assetId = projectTtsAssetId(input.take.takeId);
  const previous = state.assets.find((item) => item.assetId === assetId);
  const entry: ProjectTtsAssetManifestEntry = {
    assetId,
    segmentId: input.take.segmentId,
    sourceRevision: input.take.sourceRevision,
    takeId: input.take.takeId,
    jobId: input.take.jobId,
    ...(input.take.uploadId ? { uploadId: input.take.uploadId } : {}),
    mediaId: input.mediaId,
    ...(input.sha256 ? { sha256: input.sha256 } : {}),
    byteSize: input.byteSize,
    mimeType: input.mimeType,
    ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
    updatedAt: input.updatedAt ?? Date.now(),
  };
  return {
    ...state,
    assets: [
      ...state.assets.filter((item) => item.assetId !== assetId),
      { ...previous, ...entry },
    ],
  };
}

export async function sha256Blob(blob: Blob): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface ProjectTtsAssetIntegrityIssue {
  assetId: string;
  mediaId: string;
  reason:
    | "missing-media"
    | "missing-blob"
    | "size-mismatch"
    | "hash-mismatch"
    | "hash-unavailable";
}

/**
 * Validate only project-local TTS media references. Remote upload-only entries
 * have no mediaId and are intentionally not treated as missing local media.
 */
export async function validateProjectTtsAssetManifest(
  state: ProjectTtsState | undefined,
  mediaItems: ReadonlyArray<Pick<MediaItem, "id" | "blob" | "isPlaceholder">>,
): Promise<ProjectTtsAssetIntegrityIssue[]> {
  const issues: ProjectTtsAssetIntegrityIssue[] = [];
  for (const asset of state?.assets ?? []) {
    if (!asset.mediaId) continue;
    const item = mediaItems.find((candidate) => candidate.id === asset.mediaId);
    if (!item) {
      issues.push({ assetId: asset.assetId, mediaId: asset.mediaId, reason: "missing-media" });
      continue;
    }
    if (item.isPlaceholder || !(item.blob instanceof Blob)) {
      issues.push({ assetId: asset.assetId, mediaId: asset.mediaId, reason: "missing-blob" });
      continue;
    }
    if (asset.byteSize !== undefined && item.blob.size !== asset.byteSize) {
      issues.push({ assetId: asset.assetId, mediaId: asset.mediaId, reason: "size-mismatch" });
      continue;
    }
    if (asset.sha256) {
      const actualHash = await sha256Blob(item.blob);
      if (!actualHash) {
        issues.push({ assetId: asset.assetId, mediaId: asset.mediaId, reason: "hash-unavailable" });
      } else if (actualHash !== asset.sha256) {
        issues.push({ assetId: asset.assetId, mediaId: asset.mediaId, reason: "hash-mismatch" });
      }
    }
  }
  return issues;
}
