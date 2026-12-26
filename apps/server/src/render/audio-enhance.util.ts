/**
 * Local FFmpeg audio post-processing presets: FFT denoise (`afftdn`),
 * high-pass and peaking EQ for voice clarity.
 *
 * Decision (docs/openfilm-borrow-todo.md P1-3-3): presets are pure FFmpeg
 * filter strings (no model, no cloud), applied once at the end of the chain
 * BEFORE the final `loudnorm` so loudness normalization still targets the
 * processed signal. Analysis helpers (`astats`, `showspectrumpic`) expose
 * noise floor / RMS / spectrum images in Look and video-eval reports.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "./ffmpeg.utils";

export type AudioEnhancePreset = "voice" | "voice-strong" | "denoise";

export interface AudioEnhanceEqualizerBand {
  /** Center frequency in Hz (20..20000). */
  frequency: number;
  /** Boost/cut in dB (-18..18). */
  gainDb: number;
  /** Q width 0.1..10 (default 1). */
  q?: number;
}

export interface AudioEnhanceTarget {
  /** Base preset (default `voice`); `off`/`none` disables enhancement. */
  preset?: AudioEnhancePreset | "off" | "none";
  /** afftdn `nr` (0.01..97); `false` disables the denoise stage. */
  noiseReduction?: number | false;
  /** afftdn `nf` in dB (-80..-20). */
  noiseFloorDb?: number;
  /** High-pass cutoff in Hz (20..400); `false` disables the high-pass stage. */
  highpassHz?: number | false;
  /** Replaces the preset's peaking EQ bands (max 8 bands). */
  equalizer?: AudioEnhanceEqualizerBand[];
}

export type AudioEnhanceSetting = boolean | AudioEnhancePreset | AudioEnhanceTarget;

export interface NormalizedAudioEnhance {
  /** Preset name, `custom` when only custom overrides were supplied, or the preset name itself. */
  preset: string;
  filters: string[];
  filter: string;
  noiseReduction?: number;
  noiseFloorDb?: number;
  highpassHz?: number;
  eqBands: number;
  label: string;
}

export interface AudioSignalStats {
  /** astats overall peak level in dBFS. */
  peakLevelDb?: number;
  /** astats overall RMS level in dBFS. */
  rmsLevelDb?: number;
  /** astats overall RMS peak in dBFS. */
  rmsPeakDb?: number;
  /** astats overall noise floor in dBFS. */
  noiseFloorDb?: number;
  dcOffset?: number;
  flatFactor?: number;
}

export const AUDIO_ENHANCE_PRESETS: AudioEnhancePreset[] = ["voice", "voice-strong", "denoise"];

interface PresetDefinition {
  highpassHz?: number;
  noiseReduction: number;
  noiseFloorDb: number;
  equalizer: AudioEnhanceEqualizerBand[];
}

const PRESET_DEFINITIONS: Record<AudioEnhancePreset, PresetDefinition> = {
  voice: {
    highpassHz: 80,
    noiseReduction: 12,
    noiseFloorDb: -35,
    equalizer: [
      { frequency: 220, gainDb: -1.5, q: 1 },
      { frequency: 3000, gainDb: 2.5, q: 1.2 },
    ],
  },
  "voice-strong": {
    highpassHz: 90,
    noiseReduction: 18,
    noiseFloorDb: -32,
    equalizer: [
      { frequency: 220, gainDb: -2, q: 1 },
      { frequency: 3000, gainDb: 3.5, q: 1.2 },
      { frequency: 6500, gainDb: 1.5, q: 1.5 },
    ],
  },
  denoise: {
    noiseReduction: 12,
    noiseFloorDb: -35,
    equalizer: [],
  },
};

function formatNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

function isValidEqualizerBand(band: unknown): band is AudioEnhanceEqualizerBand {
  if (!band || typeof band !== "object") return false;
  const value = band as Record<string, unknown>;
  if (typeof value.frequency !== "number" || !Number.isFinite(value.frequency)) return false;
  if (value.frequency < 20 || value.frequency > 20000) return false;
  if (typeof value.gainDb !== "number" || !Number.isFinite(value.gainDb)) return false;
  if (value.gainDb < -18 || value.gainDb > 18) return false;
  if (value.q !== undefined) {
    if (typeof value.q !== "number" || !Number.isFinite(value.q)) return false;
    if (value.q < 0.1 || value.q > 10) return false;
  }
  return true;
}

function buildFilters(config: {
  highpassHz?: number;
  noiseReduction?: number;
  noiseFloorDb?: number;
  equalizer: AudioEnhanceEqualizerBand[];
}): string[] {
  const filters: string[] = [];
  if (config.highpassHz !== undefined) filters.push(`highpass=f=${formatNumber(config.highpassHz)}`);
  if (config.noiseReduction !== undefined && config.noiseFloorDb !== undefined) {
    filters.push(
      `afftdn=nr=${formatNumber(config.noiseReduction)}:nf=${formatNumber(config.noiseFloorDb)}:tn=1`,
    );
  }
  for (const band of config.equalizer) {
    filters.push(
      `equalizer=f=${formatNumber(band.frequency)}:t=q:w=${formatNumber(band.q ?? 1)}:g=${formatNumber(band.gainDb)}`,
    );
  }
  return filters;
}

function labelFor(
  preset: string,
  filters: string[],
  parts: { noiseReduction?: number; noiseFloorDb?: number; highpassHz?: number; eqBands: number },
): string {
  const bits: string[] = [];
  if (parts.highpassHz !== undefined) bits.push(`highpass=${parts.highpassHz}Hz`);
  if (parts.noiseReduction !== undefined) {
    bits.push(`afftdn nr=${parts.noiseReduction} nf=${parts.noiseFloorDb}dB`);
  }
  if (parts.eqBands > 0) bits.push(`EQ×${parts.eqBands}`);
  return bits.length ? `${preset} (${bits.join(", ")})` : `${preset} (${filters.length} filters)`;
}

function finalize(
  preset: string,
  filters: string[],
  parts: { noiseReduction?: number; noiseFloorDb?: number; highpassHz?: number; eqBands: number },
): NormalizedAudioEnhance | undefined {
  if (!filters.length) return undefined;
  return {
    preset,
    filters,
    filter: filters.join(","),
    ...(parts.noiseReduction !== undefined ? { noiseReduction: parts.noiseReduction } : {}),
    ...(parts.noiseReduction !== undefined && parts.noiseFloorDb !== undefined
      ? { noiseFloorDb: parts.noiseFloorDb }
      : {}),
    ...(parts.highpassHz !== undefined ? { highpassHz: parts.highpassHz } : {}),
    eqBands: parts.eqBands,
    label: labelFor(preset, filters, parts),
  };
}

/**
 * Normalize a raw request into a concrete filter chain. Invalid settings are
 * rejected (`undefined`) instead of silently clamped, mirroring
 * `normalizeLoudnessTarget`.
 */
export function normalizeAudioEnhance(raw: unknown): NormalizedAudioEnhance | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (raw === true) return presetEnhance("voice");
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if (!value || value === "off" || value === "none" || value === "false") return undefined;
    if ((AUDIO_ENHANCE_PRESETS as string[]).includes(value)) return presetEnhance(value as AudioEnhancePreset);
    return undefined;
  }
  if (typeof raw !== "object") return undefined;
  const target = raw as AudioEnhanceTarget;

  let presetName: AudioEnhancePreset | "custom" = "voice";
  if (target.preset !== undefined) {
    if (typeof target.preset !== "string") return undefined;
    const requested = target.preset.trim().toLowerCase();
    if (requested === "off" || requested === "none") return undefined;
    if (!(AUDIO_ENHANCE_PRESETS as string[]).includes(requested)) return undefined;
    presetName = requested as AudioEnhancePreset;
  }
  const base = PRESET_DEFINITIONS[presetName];

  let highpassHz = base.highpassHz;
  if (target.highpassHz !== undefined) {
    if (target.highpassHz === false) {
      highpassHz = undefined;
    } else {
      if (
        typeof target.highpassHz !== "number" ||
        !Number.isFinite(target.highpassHz) ||
        target.highpassHz < 20 ||
        target.highpassHz > 400
      ) {
        return undefined;
      }
      highpassHz = target.highpassHz;
    }
  }

  let noiseReduction: number | undefined = base.noiseReduction;
  let noiseFloorDb: number | undefined = base.noiseFloorDb;
  if (target.noiseReduction !== undefined) {
    if (target.noiseReduction === false) {
      noiseReduction = undefined;
      noiseFloorDb = undefined;
    } else {
      if (
        typeof target.noiseReduction !== "number" ||
        !Number.isFinite(target.noiseReduction) ||
        target.noiseReduction < 0.01 ||
        target.noiseReduction > 97
      ) {
        return undefined;
      }
      noiseReduction = target.noiseReduction;
    }
  }
  if (target.noiseFloorDb !== undefined) {
    if (
      typeof target.noiseFloorDb !== "number" ||
      !Number.isFinite(target.noiseFloorDb) ||
      target.noiseFloorDb < -80 ||
      target.noiseFloorDb > -20
    ) {
      return undefined;
    }
    noiseFloorDb = target.noiseFloorDb;
  }
  if (noiseReduction === undefined) noiseFloorDb = undefined;

  let equalizer = base.equalizer;
  if (target.equalizer !== undefined) {
    if (!Array.isArray(target.equalizer) || target.equalizer.length > 8) return undefined;
    if (!target.equalizer.every(isValidEqualizerBand)) return undefined;
    equalizer = target.equalizer;
  }
  if (!noiseReduction && !highpassHz && !equalizer.length) return undefined;

  const filters = buildFilters({ highpassHz, noiseReduction, noiseFloorDb, equalizer });
  return finalize(presetName, filters, {
    highpassHz,
    noiseReduction,
    noiseFloorDb,
    eqBands: equalizer.length,
  });
}

function presetEnhance(preset: AudioEnhancePreset): NormalizedAudioEnhance | undefined {
  const base = PRESET_DEFINITIONS[preset];
  const filters = buildFilters(base);
  return finalize(preset, filters, {
    highpassHz: base.highpassHz,
    noiseReduction: base.noiseReduction,
    noiseFloorDb: base.noiseFloorDb,
    eqBands: base.equalizer.length,
  });
}

/**
 * Build the FFmpeg filter chain for a setting. Accepts raw request values or
 * an already-normalized object so callers do not re-validate.
 */
export function buildAudioEnhanceFilter(
  setting: AudioEnhanceSetting | NormalizedAudioEnhance | null | undefined,
): string | undefined {
  if (
    setting &&
    typeof setting === "object" &&
    "filter" in setting &&
    Array.isArray((setting as NormalizedAudioEnhance).filters)
  ) {
    return (setting as NormalizedAudioEnhance).filter || undefined;
  }
  return normalizeAudioEnhance(setting)?.filter;
}

function parseLevel(value: string): number | undefined {
  const lower = value.trim().toLowerCase();
  if (!lower || lower === "-inf" || lower === "inf" || lower === "nan") return undefined;
  const parsed = Number(lower);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse the final `Overall` statistics block printed by `astats`. */
export function parseAstats(stderr: string): AudioSignalStats | null {
  const text = String(stderr ?? "");
  const lines = text.split(/\r?\n/);
  let overallIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/\bOverall\b/.test(lines[i])) overallIndex = i;
  }
  if (overallIndex < 0) return null;
  const parsed: AudioSignalStats = {};
  for (const line of lines.slice(overallIndex + 1)) {
    const match = /\]\s*([^:]+):\s*(-?[0-9.eE+-]+|-inf|inf|nan)\s*$/.exec(line.trim());
    if (!match) continue;
    const label = match[1].trim();
    const value = parseLevel(match[2]);
    if (value === undefined) continue;
    if (label === "Peak level dB") parsed.peakLevelDb = value;
    else if (label === "RMS level dB") parsed.rmsLevelDb = value;
    else if (label === "RMS peak dB") parsed.rmsPeakDb = value;
    else if (label === "Noise floor dB") parsed.noiseFloorDb = value;
    else if (label === "DC offset") parsed.dcOffset = value;
    else if (label === "Flat factor") parsed.flatFactor = value;
  }
  return Object.keys(parsed).length ? parsed : null;
}

export interface MeasureAudioSignalOptions {
  ffmpegPath?: string;
  timeoutSec?: number;
  /** Optional filter chain applied before `astats` (used for enhanced previews). */
  af?: string;
  signal?: AbortSignal;
}

/** Measure one audio stream's level/noise floor with `astats` (read-only). */
export async function measureAudioSignal(
  file: string,
  options: MeasureAudioSignalOptions = {},
): Promise<(AudioSignalStats & { af?: string }) | null> {
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
  const chain = `${options.af ? `${options.af},` : ""}astats=metadata=0:reset=0`;
  const result = await run(
    ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", chain, "-f", "null", "-"],
    { command: ffmpeg, timeoutSec: options.timeoutSec ?? 120, signal: options.signal },
  ).catch(() => null);
  if (!result || result.code !== 0) return null;
  const parsed = parseAstats(result.stderr);
  if (!parsed) return null;
  return options.af ? { ...parsed, af: options.af } : parsed;
}

export interface SpectrumImageOptions {
  ffmpegPath?: string;
  timeoutSec?: number;
  width?: number;
  height?: number;
  signal?: AbortSignal;
}

/** Render a log-scale spectrogram PNG with `showspectrumpic`. */
export async function writeSpectrumImage(
  file: string,
  outPng: string,
  options: SpectrumImageOptions = {},
): Promise<boolean> {
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
  const width = Math.max(64, Math.min(1920, Math.round(options.width ?? 640)));
  const height = Math.max(64, Math.min(1080, Math.round(options.height ?? 240)));
  try {
    fs.mkdirSync(path.dirname(outPng), { recursive: true });
  } catch {
    return false;
  }
  const result = await run(
    [
      "-y", "-hide_banner", "-loglevel", "error", "-nostats",
      "-i", file, "-vn",
      "-lavfi", `showspectrumpic=s=${width}x${height}:legend=1:scale=log`,
      "-frames:v", "1",
      outPng,
    ],
    { command: ffmpeg, timeoutSec: options.timeoutSec ?? 120, signal: options.signal },
  ).catch(() => null);
  if (!result || result.code !== 0) return false;
  try {
    return fs.statSync(outPng).size > 0;
  } catch {
    return false;
  }
}
