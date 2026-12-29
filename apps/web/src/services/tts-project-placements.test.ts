import { describe, expect, it } from "vitest";
import {
  isCurrentTtsPlacement,
  resolveLegacyTtsPlacementPatches,
  resolveTtsProjectPlacements,
} from "./tts-project-placements";

describe("TTS project placements", () => {
  it("restores placement references from project timeline metadata and prefers the current take", () => {
    const segments = [{
      key: "0-8",
      segmentId: "segment-a",
      sourceRevision: "revision-a",
      takeId: "take-new",
      jobId: "job-new",
      accepted: true,
    }];
    const tracks = [{
      clips: [
        {
          id: "old-clip",
          mediaId: "old-media",
          startTime: 0,
          metadata: {
            ttsSegmentId: "segment-a",
            ttsSourceRevision: "revision-a",
            ttsTakeId: "take-old",
            ttsJobId: "job-old",
          },
        },
        {
          id: "current-clip",
          mediaId: "current-media",
          startTime: 8,
          metadata: {
            ttsSegmentId: "segment-a",
            ttsSourceRevision: "revision-a",
            ttsTakeId: "take-new",
            ttsJobId: "job-new",
          },
        },
      ],
    }];

    expect(resolveTtsProjectPlacements(segments, tracks)).toEqual({
      "0-8": {
        mediaId: "current-media",
        clipId: "current-clip",
        takeId: "take-new",
        jobId: "job-new",
      },
    });
  });

  it("keeps an older take visible as a placement target without treating it as the current take", () => {
    const segment = {
      key: "0-8",
      segmentId: "segment-a",
      sourceRevision: "revision-a",
      takeId: "take-new",
      jobId: "job-new",
      accepted: false,
    };
    const placement = resolveTtsProjectPlacements([segment], [{
      clips: [{
        id: "old-clip",
        mediaId: "old-media",
        startTime: 0,
        metadata: {
          ttsSegmentId: "segment-a",
          ttsSourceRevision: "revision-a",
          ttsTakeId: "take-old",
          ttsJobId: "job-old",
        },
      }],
    }])["0-8"];

    expect(placement).toMatchObject({ clipId: "old-clip", takeId: "take-old", jobId: "job-old" });
    expect(isCurrentTtsPlacement(placement, segment)).toBe(false);
    expect(isCurrentTtsPlacement({ ...placement, takeId: "take-new", jobId: "job-new" }, segment)).toBe(true);
  });

  it("migrates only matching legacy local mappings into project clip identity metadata", () => {
    const segment = {
      key: "0-8",
      segmentId: "segment-a",
      sourceRevision: "revision-a",
      takeId: "take-a",
      jobId: "job-a",
      accepted: false,
      reviewStatus: "rejected" as const,
    };
    const tracks = [{
      clips: [
        { id: "legacy-clip", mediaId: "legacy-media", startTime: 0 },
        {
          id: "other-clip",
          mediaId: "other-media",
          startTime: 5,
          metadata: { ttsSegmentId: "different-segment" },
        },
      ],
    }];

    expect(resolveLegacyTtsPlacementPatches([segment], tracks, {
      "0-8": { clipId: "legacy-clip", mediaId: "legacy-media" },
      "missing": { clipId: "not-here", mediaId: "not-here" },
    })).toEqual([{
      clipId: "legacy-clip",
      metadata: {
        ttsAccepted: false,
        ttsReviewStatus: "rejected",
        ttsSegmentId: "segment-a",
        ttsSourceRevision: "revision-a",
        ttsTakeId: "take-a",
        ttsJobId: "job-a",
      },
    }]);
  });

  it("does not migrate a stale media reference or an ambiguous media-only fallback", () => {
    const segment = {
      key: "0-8",
      segmentId: "segment-a",
      sourceRevision: "revision-a",
      takeId: "take-a",
      jobId: "job-a",
      accepted: false,
    };
    const tracks = [{
      clips: [
        { id: "reused-clip-id", mediaId: "new-media", startTime: 0 },
        { id: "duplicate-a", mediaId: "shared-media", startTime: 5 },
        { id: "duplicate-b", mediaId: "shared-media", startTime: 10 },
      ],
    }];

    expect(resolveLegacyTtsPlacementPatches([segment], tracks, {
      "0-8": { clipId: "reused-clip-id", mediaId: "old-media" },
    })).toEqual([]);
    expect(resolveLegacyTtsPlacementPatches([{
      ...segment,
      key: "fallback",
      segmentId: "segment-b",
    }], tracks, {
      fallback: { clipId: "missing-clip", mediaId: "shared-media" },
    })).toEqual([]);
  });
});
