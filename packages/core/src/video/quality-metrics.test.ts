import { describe, expect, it } from "vitest";
import {
  DEFAULT_PSNR_THRESHOLD_DB,
  computePsnr,
  evaluatePsnrRegression,
} from "./quality-metrics";

describe("export quality regression metrics (V4)", () => {
  it("returns Infinity for identical frames", () => {
    const frame = new Uint8Array([10, 20, 30, 40]);
    expect(computePsnr(frame, frame)).toBe(Number.POSITIVE_INFINITY);
  });

  it("scores small pixel differences above threshold and large ones below", () => {
    const baseline = new Uint8Array(256).fill(120);
    const subtle = new Uint8Array(256).fill(121);
    const severe = new Uint8Array(256).fill(0);

    const subtlePsnr = computePsnr(baseline, subtle);
    const severePsnr = computePsnr(baseline, severe);

    expect(subtlePsnr).toBeGreaterThan(DEFAULT_PSNR_THRESHOLD_DB);
    expect(severePsnr).toBeLessThan(DEFAULT_PSNR_THRESHOLD_DB);
  });

  it("reports regressed frame indices in a sequence comparison", () => {
    const baseline = new Uint8Array([100, 100, 100, 100]);
    const good = new Uint8Array([101, 100, 100, 100]);
    const bad = new Uint8Array([0, 0, 0, 0]);
    const result = evaluatePsnrRegression([baseline, baseline, baseline], [good, bad, good], {
      thresholdDb: 30,
    });

    expect(result.frames).toBe(3);
    expect(result.regressedFrames).toEqual([1]);
    expect(result.passed).toBe(false);
    expect(result.minDb).toBeLessThan(30);
    expect(result.averageDb).toBeGreaterThan(30);
  });

  it("passes when all frames meet the threshold and rejects mismatched inputs", () => {
    const frame = new Uint8Array([50, 60, 70, 80]);
    const candidate = new Uint8Array([51, 60, 70, 80]);
    const result = evaluatePsnrRegression([frame, frame], [candidate, frame]);
    expect(result.passed).toBe(true);
    expect(result.regressedFrames).toEqual([]);

    expect(() => computePsnr(frame, new Uint8Array(2))).toThrow(/尺寸不一致/);
    expect(() => evaluatePsnrRegression([frame], [])).toThrow(/帧数不一致/);
  });
});
