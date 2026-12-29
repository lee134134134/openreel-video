import { describe, expect, it } from "vitest";
import {
  hasReviewedTtsTaskTarget,
  matchesReviewedTtsTaskTarget,
  matchesReviewedTtsTaskTake,
  splitForReviewedTts,
  type ReviewedTtsSegment,
} from "./ReviewedTtsSegments";

describe("splitForReviewedTts", () => {
  it("preserves authored paragraph order and text while splitting paragraphs", () => {
    const text = "第一段第一句。第一段第二句！\n\n第二段内容。";
    expect(splitForReviewedTts(text)).toEqual([
      "第一段第一句。第一段第二句！",
      "第二段内容。",
    ]);
  });

  it("splits long narration into takes no longer than 280 characters", () => {
    const parts = splitForReviewedTts(`${"甲".repeat(200)}。${"乙".repeat(200)}。`);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => [...part].length <= 280)).toBe(true);
    expect(parts.join("")).toBe(`${"甲".repeat(200)}。${"乙".repeat(200)}。`);
  });

  it("keeps every non-empty script character in order", () => {
    const text = "开头。\n\n结尾！";
    expect(splitForReviewedTts(text).join("")).toBe("开头。结尾！");
  });
});

describe("ReviewedTtsSegments task targets", () => {
  const segment: Pick<ReviewedTtsSegment, "segmentId" | "sourceRevision" | "takeId"> = {
    segmentId: "segment-1",
    sourceRevision: "revision-2",
    takeId: "take-3",
  };

  it("matches the exact segment revision and separately verifies the take", () => {
    const target = {
      type: "tts-segment" as const,
      segmentId: "segment-1",
      sourceRevision: "revision-2",
      takeId: "take-3",
    };
    expect(matchesReviewedTtsTaskTarget(segment, target)).toBe(true);
    expect(hasReviewedTtsTaskTarget([segment], target)).toBe(true);
    expect(matchesReviewedTtsTaskTake(segment, target)).toBe(true);
    expect(matchesReviewedTtsTaskTarget(segment, { ...target, sourceRevision: "older-revision" })).toBe(false);
    expect(matchesReviewedTtsTaskTake(segment, { ...target, takeId: "older-take" })).toBe(false);
  });

  it("does not claim a match for a different segment and accepts legacy segment-only targets", () => {
    expect(matchesReviewedTtsTaskTarget(segment, {
      type: "tts-segment",
      segmentId: "other-segment",
    })).toBe(false);
    expect(hasReviewedTtsTaskTarget([segment], {
      type: "tts-segment",
      segmentId: "other-segment",
    })).toBe(false);
    expect(matchesReviewedTtsTaskTarget(segment, {
      type: "tts-segment",
      segmentId: "segment-1",
    })).toBe(true);
    expect(matchesReviewedTtsTaskTake(segment, {
      type: "tts-segment",
      segmentId: "segment-1",
    })).toBe(true);
  });
});
