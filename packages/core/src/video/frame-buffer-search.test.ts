import { describe, expect, it } from "vitest";
import { findLastIndexAtOrBefore } from "./frame-buffer-search";

describe("findLastIndexAtOrBefore", () => {
  const frames = [{ t: 0 }, { t: 0.5 }, { t: 1 }, { t: 1.5 }];
  const byTime = (frame: { t: number }) => frame.t;

  it("finds the last frame at or before the target", () => {
    expect(findLastIndexAtOrBefore(frames, -1, byTime)).toBe(-1);
    expect(findLastIndexAtOrBefore(frames, 0, byTime)).toBe(0);
    expect(findLastIndexAtOrBefore(frames, 0.75, byTime)).toBe(1);
    expect(findLastIndexAtOrBefore(frames, 1, byTime)).toBe(2);
    expect(findLastIndexAtOrBefore(frames, 99, byTime)).toBe(3);
  });

  it("handles empty buffers", () => {
    expect(findLastIndexAtOrBefore([], 1, byTime)).toBe(-1);
  });
});
