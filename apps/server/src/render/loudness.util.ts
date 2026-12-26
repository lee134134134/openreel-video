/**
 * Loudness measurement + normalization helpers (EBU R128 / ITU-R BS.1770).
 *
 * Decision (see docs/openfilm-borrow-todo.md P0-1): normalization uses FFmpeg's
 * single-pass `loudnorm` for the final mux (`I=target:TP=peak:LRA=11`) instead of
 * a two-pass measure-then-gain. Single-pass keeps render argument builders pure
 * and deterministic (one encode, no extra decode of the finished mix). Detailed
 * measurements for reports/evals use `ebur128=peak=true`, and `suggestedGainDb`
 * tells callers how far a mix is from the target.
 */
import { run } from "./ffmpeg.utils";

export interface LoudnessTarget {
  targetLufs: number;
  truePeakDb: number;
  /** Loudness range target, default 11 LU. */
  lra?: number;
}

export interface LoudnessMeasurement {
  integratedLufs: number;
  truePeakDb: number;
  lra: number;
  /** Gain (dB) that would move the integrated loudness to the target. */
  suggestedGainDb: number;
}

export const DEFAULT_LOUDNESS_TARGET: Required<LoudnessTarget> = {
  targetLufs: -14,
  truePeakDb: -1,
  lra: 11,
};

export const LOUDNESS_PRESETS: Record<string, Required<LoudnessTarget>> = {
  "short-video": { targetLufs: -14, truePeakDb: -1, lra: 11 },
  podcast: { targetLufs: -16, truePeakDb: -1, lra: 11 },
  broadcast: { targetLufs: -23, truePeakDb: -1, lra: 11 },
};

function finiteInRange(value: unknown, min: number, max: number): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return undefined;
  return parsed;
}

function validTarget(input: Partial<LoudnessTarget>): Required<LoudnessTarget> | undefined {
  const targetLufs = finiteInRange(input.targetLufs, -40, -4);
  const truePeakDb = finiteInRange(input.truePeakDb, -9, 0);
  if (targetLufs === undefined || truePeakDb === undefined) return undefined;
  const lra = input.lra === undefined ? DEFAULT_LOUDNESS_TARGET.lra : finiteInRange(input.lra, 1, 30);
  if (lra === undefined) return undefined;
  return { targetLufs, truePeakDb, lra };
}

/**
 * Accept the flexible API/payload shapes: `true` or a preset name resolves to a
 * preset, an object is validated field-by-field, and anything else (including
 * `false`/null/undefined) disables normalization.
 */
export function normalizeLoudnessTarget(raw: unknown): Required<LoudnessTarget> | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (raw === true) return { ...DEFAULT_LOUDNESS_TARGET };
  if (typeof raw === "string") {
    const preset = LOUDNESS_PRESETS[raw.trim().toLowerCase()];
    return preset ? { ...preset } : undefined;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return validTarget(raw as Partial<LoudnessTarget>);
  }
  return undefined;
}

/** FFmpeg audio filter for a single-pass EBU R128 normalization. */
export function buildLoudnormFilter(target: LoudnessTarget): string {
  const resolved = validTarget(target) ?? DEFAULT_LOUDNESS_TARGET;
  return `loudnorm=I=${resolved.targetLufs}:TP=${resolved.truePeakDb}:LRA=${resolved.lra}`;
}

function lastNumber(text: string, pattern: RegExp): number | undefined {
  let value: number | undefined;
  for (const match of text.matchAll(pattern)) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) value = parsed;
  }
  return value;
}

/**
 * Parse the summary block emitted by `ffmpeg -af ebur128=peak=true -f null -`.
 * The filter prints periodic progress lines plus one final summary; taking the
 * last match of each field picks the summary. Returns undefined when the input
 * has no audio or the summary is incomplete.
 */
export function parseEbur128(
  stderr: string,
  target: LoudnessTarget = DEFAULT_LOUDNESS_TARGET,
): LoudnessMeasurement | undefined {
  const integratedLufs = lastNumber(stderr, /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g);
  const lra = lastNumber(stderr, /LRA:\s*(-?\d+(?:\.\d+)?)\s*LU/g);
  const truePeakDb = lastNumber(stderr, /Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g);
  if (integratedLufs === undefined || truePeakDb === undefined) return undefined;
  const resolvedTarget = validTarget(target) ?? DEFAULT_LOUDNESS_TARGET;
  const suggestedGainDb = Math.max(-20, Math.min(20, resolvedTarget.targetLufs - integratedLufs));
  return {
    integratedLufs,
    truePeakDb,
    lra: lra ?? 0,
    suggestedGainDb: Math.round(suggestedGainDb * 100) / 100,
  };
}

export interface MeasureLoudnessOptions {
  ffmpegPath?: string;
  target?: LoudnessTarget;
  timeoutSec?: number;
}

/**
 * Measure a media file's integrated loudness and true peak. Returns null when
 * the file has no audio stream or FFmpeg cannot analyse it (callers decide
 * whether that is a warning or an error).
 */
export async function measureLoudness(
  filePath: string,
  options: MeasureLoudnessOptions = {},
): Promise<LoudnessMeasurement | null> {
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run([
      "-hide_banner", "-nostats", "-i", filePath,
      "-vn", "-af", "ebur128=peak=true", "-f", "null", "-",
    ], { command: ffmpeg, timeoutSec: options.timeoutSec ?? 300 });
  } catch {
    return null;
  }
  if (result.code !== 0) return null;
  return parseEbur128(result.stderr, options.target) ?? null;
}
