import type { Timeline } from "./timeline";
import type { TextClip } from "../text/types";
import type { ShapeClip, SVGClip, StickerClip } from "../graphics/types";
import type { AdjustmentLayer } from "../video/adjustment-layer-engine";
import type { Mask } from "../video/mask-engine";
import type { MultiCamGroup } from "../video/multicam-engine";
import type {
  CompoundClip,
  CompoundClipInstance,
} from "../timeline/nested-sequence-engine";
import type {
  MotionComposition,
  MotionCompositionInstance,
} from "../motion/types";
import type { MotionShaderDef } from "../motion/shaders/types";
import type { CreationProjectState } from "../creation";

export interface ProjectSettings {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly sampleRate: number;
  readonly channels: number;
}

export type ProjectTtsReviewStatus = "pending" | "accepted" | "rejected";

/** Durable identity/review reference for an immutable audio generation take. */
export interface ProjectTtsTakeReference {
  readonly segmentId: string;
  readonly sourceRevision: string;
  readonly takeId: string;
  readonly jobId: string;
  readonly reviewStatus: ProjectTtsReviewStatus;
  readonly reviewedAt?: number;
  readonly uploadId?: string;
  readonly url?: string;
  readonly durationSec?: number;
}

/** Project-owned manifest for a TTS take; local media is independently stored by mediaId. */
export interface ProjectTtsAssetManifestEntry {
  readonly assetId: string;
  readonly segmentId: string;
  readonly sourceRevision: string;
  readonly takeId: string;
  readonly jobId: string;
  readonly uploadId?: string;
  readonly mediaId?: string;
  readonly sha256?: string;
  readonly byteSize?: number;
  readonly mimeType?: string;
  readonly durationSec?: number;
  readonly updatedAt: number;
}

/** Current and accepted take pointers are separate so a fresh take cannot replace accepted audio implicitly. */
export interface ProjectTtsSegmentRevision {
  readonly segmentId: string;
  readonly sourceRevision: string;
  readonly currentTakeId?: string;
  readonly acceptedTakeId?: string;
  readonly updatedAt: number;
}

export interface ProjectTtsState {
  readonly version: 1;
  readonly segments: readonly ProjectTtsSegmentRevision[];
  readonly takes: readonly ProjectTtsTakeReference[];
  readonly assets: readonly ProjectTtsAssetManifestEntry[];
}

export interface ProjectAiStudioState {
  readonly version: 1;
  readonly tts?: ProjectTtsState;
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly settings: ProjectSettings;
  readonly mediaLibrary: MediaLibrary;
  readonly timeline: Timeline;
  readonly textClips?: TextClip[];
  readonly shapeClips?: ShapeClip[];
  readonly svgClips?: SVGClip[];
  readonly stickerClips?: StickerClip[];
  readonly adjustmentLayers?: AdjustmentLayer[];
  readonly masks?: Mask[];
  readonly multicamGroups?: MultiCamGroup[];
  readonly compoundClips?: CompoundClip[];
  readonly nestedInstances?: CompoundClipInstance[];
  readonly motionCompositions?: MotionComposition[];
  readonly motionInstances?: MotionCompositionInstance[];
  readonly generatedShaders?: readonly MotionShaderDef[];
  readonly creation?: CreationProjectState;
  /** Durable AI Studio task/take references and asset manifests. */
  readonly aiStudio?: ProjectAiStudioState;
  /** Feature capabilities required to edit this project without data loss. */
  readonly capabilities?: readonly string[];
  /** Oldest project reader version that can safely open this project. */
  readonly minimumReaderVersion?: string;
}

export interface MediaLibrary {
  readonly items: MediaItem[];
}

export interface MediaItem {
  readonly id: string;
  readonly name: string;
  readonly type: "video" | "audio" | "image";
  readonly fileHandle: FileSystemFileHandle | null;
  readonly blob: Blob | null;
  readonly metadata: MediaMetadata;
  readonly thumbnailUrl: string | null;
  readonly waveformData: Float32Array | null;
  readonly filmstripThumbnails?: FilmstripThumbnail[];
  readonly isPlaceholder?: boolean;
  readonly originalUrl?: string;
  /** File hint stored in JSON for cross-session/cross-machine asset matching */
  readonly sourceFile?: { name: string; size: number; lastModified: number; folder?: string };
  /** True while a background KieAI generation task is in progress */
  readonly isPending?: boolean;
  /** True when polling exhausted all retries — shows manual retry button */
  readonly kieaiError?: boolean;
  /** KieAI task ID used to poll for completion */
  readonly kieaiTaskId?: string;
}

/** Thumbnail for filmstrip display in timeline */
export interface FilmstripThumbnail {
  readonly timestamp: number;
  readonly url: string;
}

export interface MediaMetadata {
  readonly duration: number; // In seconds
  readonly width: number; // For video/image
  readonly height: number; // For video/image
  readonly frameRate: number; // For video
  readonly codec: string;
  readonly sampleRate: number; // For audio
  readonly channels: number; // For audio
  readonly fileSize: number;
  /** Number of audio tracks in the file (may be > 1 for multi-track video/audio files) */
  readonly audioTrackCount?: number;
  /** Optional source-stream flags preserved by modern importers. */
  readonly hasVideo?: boolean;
  readonly hasAudio?: boolean;
}
