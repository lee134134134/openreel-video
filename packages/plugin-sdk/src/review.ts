/**
 * Timestamped frame-level (video) and second-level (audio) human review items.
 * Shared between the NestJS server (`apps/server/src/review`) and the web UI
 * (`RenderedVideoCard`, `TextToSpeechPanel`).
 */

export type MediaReviewTargetType = "video" | "audio";

export type MediaReviewItemStatus = "open" | "fixed" | "verified";

export interface MediaReviewItemDTO {
  id: string;
  targetType: MediaReviewTargetType;
  /** Stable identifier: videogen job id for video, tts draft/upload/job id for audio. */
  targetId: string;
  /** 1-based review round so revisions can be re-reviewed against prior findings. */
  round: number;
  /** Playback position in seconds where the issue occurs. */
  timeSec: number;
  /** Optional end of a problematic range in seconds. */
  endSec?: number;
  /** Rounded video frame index at `fps` (video targets only). */
  frame?: number;
  /** FPS used to compute `frame` (video targets only). */
  fps?: number;
  /** 0-based scene index (video) or cue/sentence index (audio) when known. */
  segmentIndex?: number;
  /** Short snippet of the narration/subtitle/cue at this timestamp. */
  contextText?: string;
  /** Human-readable issue category (e.g. "文不对画", "错读/多音字"). */
  category: string;
  /** Free-form description of the problem and desired fix. */
  note: string;
  status: MediaReviewItemStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMediaReviewItemInput {
  targetType: MediaReviewTargetType;
  targetId: string;
  round?: number;
  timeSec: number;
  endSec?: number;
  frame?: number;
  fps?: number;
  segmentIndex?: number;
  contextText?: string;
  category?: string;
  note: string;
}

export interface UpdateMediaReviewItemInput {
  timeSec?: number;
  endSec?: number | null;
  frame?: number | null;
  fps?: number | null;
  segmentIndex?: number | null;
  contextText?: string | null;
  category?: string;
  note?: string;
  status?: MediaReviewItemStatus;
}

export interface MediaReviewListResponse {
  targetType: MediaReviewTargetType;
  targetId: string;
  /** Highest round seen so far (defaults to 1 when no items exist). */
  currentRound: number;
  counts: {
    total: number;
    open: number;
    fixed: number;
    verified: number;
  };
  items: MediaReviewItemDTO[];
}
