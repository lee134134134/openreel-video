/**
 * Export quality regression helpers (V4).
 *
 * The rendering / resource-reuse optimizations (WebGL texture reuse, WebGPU
 * staging-buffer reuse, export serialization, ...) must not change pixels.
 * These helpers compute per-frame PSNR between a pre-optimization baseline
 * and the current output so CI / verification scripts can assert a threshold
 * instead of comparing files byte-for-byte (encoders are not bit-identical).
 */

export const DEFAULT_PSNR_THRESHOLD_DB = 35;

export interface FrameSequencePsnrOptions {
  /** Pixel sample range, 255 for 8-bit RGBA/RGB frames. */
  maxValue?: number;
  /** Any frame with PSNR below this value counts as a regression. */
  thresholdDb?: number;
}

export interface FrameSequencePsnrResult {
  frames: number;
  minDb: number;
  averageDb: number;
  thresholdDb: number;
  regressedFrames: number[];
  passed: boolean;
}

/** Compute PSNR (dB) between two equally sized raw frame buffers. */
export function computePsnr(
  baseline: Uint8Array | Uint8ClampedArray,
  candidate: Uint8Array | Uint8ClampedArray,
  maxValue = 255,
): number {
  if (baseline.length !== candidate.length) {
    throw new Error(`PSNR 输入帧尺寸不一致: baseline=${baseline.length} candidate=${candidate.length}`);
  }
  if (baseline.length === 0) return Number.POSITIVE_INFINITY;
  let sumSquared = 0;
  for (let i = 0; i < baseline.length; i += 1) {
    const diff = baseline[i] - candidate[i];
    sumSquared += diff * diff;
  }
  if (sumSquared === 0) return Number.POSITIVE_INFINITY;
  const mse = sumSquared / baseline.length;
  return 10 * Math.log10((maxValue * maxValue) / mse);
}

/** Compare a frame sequence and report min/average PSNR plus per-frame regressions. */
export function evaluatePsnrRegression(
  baselineFrames: Array<Uint8Array | Uint8ClampedArray>,
  candidateFrames: Array<Uint8Array | Uint8ClampedArray>,
  options: FrameSequencePsnrOptions = {},
): FrameSequencePsnrResult {
  const maxValue = options.maxValue ?? 255;
  const thresholdDb = options.thresholdDb ?? DEFAULT_PSNR_THRESHOLD_DB;
  if (baselineFrames.length !== candidateFrames.length) {
    throw new Error(
      `PSNR 帧数不一致: baseline=${baselineFrames.length} candidate=${candidateFrames.length}`,
    );
  }
  if (baselineFrames.length === 0) {
    return { frames: 0, minDb: Number.POSITIVE_INFINITY, averageDb: Number.POSITIVE_INFINITY, thresholdDb, regressedFrames: [], passed: true };
  }
  const values: number[] = [];
  const regressedFrames: number[] = [];
  for (let i = 0; i < baselineFrames.length; i += 1) {
    const psnr = computePsnr(baselineFrames[i], candidateFrames[i], maxValue);
    values.push(psnr);
    if (psnr < thresholdDb) regressedFrames.push(i);
  }
  const minDb = Math.min(...values);
  const finite = values.filter((value) => Number.isFinite(value));
  const averageDb = finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : Number.POSITIVE_INFINITY;
  return {
    frames: baselineFrames.length,
    minDb,
    averageDb,
    thresholdDb,
    regressedFrames,
    passed: regressedFrames.length === 0,
  };
}
