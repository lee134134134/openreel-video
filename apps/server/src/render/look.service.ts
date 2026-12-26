/**
 * "Look" — the agent's eyes for rendered media (borrowed from OpenFilm's
 * `film look`): contact sheet + per-frame defect scan + EBU R128 loudness.
 *
 * This module only inspects finished files with FFmpeg/ffprobe (no browser,
 * no model calls). It is intentionally side-effect free except for writing the
 * contact-sheet/frame files into the caller-provided `outputDir`.
 */
import { Injectable } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { SettingsService } from "../config/settings.module";
import { StorageService } from "../storage/storage.service";
import { hasAudioStreamUse, run } from "./ffmpeg.utils";
import { DEFAULT_LOUDNESS_TARGET, measureLoudness, type LoudnessMeasurement } from "./loudness.util";
import {
  measureAudioSignal,
  normalizeAudioEnhance,
  writeSpectrumImage,
  type AudioEnhanceSetting,
} from "./audio-enhance.util";

export interface LookIssue {
  code: "white-flash" | "duplicate-frames" | "long-still" | "black-frames" | "plan-structure" | "loudness";
  severity: "warning" | "error";
  message: string;
  startSec?: number;
  endSec?: number;
}

export interface LookFrameTime {
  timeSec: number;
  meanLuma?: number;
}

export interface LookAudioReport {
  noiseFloorDb?: number;
  rmsLevelDb?: number;
  peakLevelDb?: number;
  /** Spectrogram PNG generated next to the contact sheet. */
  spectrumPath?: string;
  spectrumUrl?: string;
  /** Present when the caller asked to preview an enhancement preset. */
  enhanced?: {
    preset: string;
    filter: string;
    noiseFloorDb?: number;
    rmsLevelDb?: number;
    peakLevelDb?: number;
  };
}

export interface LookVideoResult {
  ok: boolean;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  /** Contact sheet file (absolute path) and its URL when generated via LookService. */
  sheetPath?: string;
  sheetUrl?: string;
  frameTimes: number[];
  frames: LookFrameTime[];
  issues: LookIssue[];
  checks: Array<{ name: string; passed: boolean; detail?: string }>;
  loudness?: (LoudnessMeasurement & { targetLufs: number; withinTarget: boolean });
  /** Local audio signal diagnostics (astats + spectrogram) when audio exists. */
  audio?: LookAudioReport;
  generatedAt: string;
}

export interface LookVideoOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  outputDir: string;
  /** Number of frames on the contact sheet (default 12). */
  count?: number;
  /** Explicit sample times in seconds (overrides count/range). */
  timesSec?: number[];
  /** Sample range [startSec, endSec] (default whole video). */
  range?: [number, number];
  /** Skip the contact sheet (scan-only mode). */
  noSheet?: boolean;
  /** Optional enhancement preset to measure as a non-destructive preview. */
  audioEnhance?: AudioEnhanceSetting;
  timeoutSec?: number;
  signal?: AbortSignal;
}

/* Scanner thresholds — kept as exported constants with rationale so tests and
 * reviewers can see why a sample is flagged. */
export const LOOK_THRESHOLDS = {
  /** Cell width of a contact-sheet thumbnail (OpenFilm CELL_WIDTH). */
  sheetCellWidth: 480,
  /** Long edge of a single-frame capture (OpenFilm FRAME_EDGE). */
  singleFrameEdge: 1568,
  /** Frames per second sampled for luma statistics (white-flash detection). */
  lumaSampleFps: 4,
  /** Mean luma (0-255) considered white; limited-range white is ~235. */
  whiteFlashYavg: 230,
  /** A white run is a flash only if its neighbors are darker than this. */
  whiteFlashNeighborMax: 205,
  /** White runs longer than this are a white scene, not a flash. */
  whiteFlashMaxSec: 1.2,
  /** Black spans shorter than this are usually transitions/fades. */
  blackMinSec: 1.0,
  blackPixelThreshold: 0.1,
  /** A frozen stretch at least this long is a defect ("still"). */
  stillMinSec: 6,
  freezeNoise: "0.003",
  /** Frames per second sampled for duplicate-frame hashing. */
  hashSampleFps: 2,
  /** Consecutive identical sampled frames at least this long are duplicates. */
  duplicateMinSec: 1.0,
} as const;

type FfmpegRunner = typeof run;

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Parse `signalstats` YAVG output (frame/pts_time followed by YAVG lines). */
export function parseLumaSamples(output: string, fps: number): LookFrameTime[] {
  const samples: LookFrameTime[] = [];
  let timeSec: number | undefined;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const timeMatch = /pts_time:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (timeMatch) {
      timeSec = Math.max(0, Number(timeMatch[1]));
      continue;
    }
    const yavgMatch = /lavfi\.signalstats\.YAVG=(\d+(?:\.\d+)?)/.exec(line);
    if (yavgMatch) {
      if (timeSec === undefined) timeSec = samples.length / Math.max(1, fps);
      samples.push({ timeSec, meanLuma: Number(yavgMatch[1]) });
    }
  }
  return samples;
}

export interface Interval {
  startSec: number;
  endSec: number;
}

/** Detect short all-white runs bounded by darker frames (white flash). */
export function detectWhiteFlashes(samples: LookFrameTime[]): Interval[] {
  const fps = LOOK_THRESHOLDS.lumaSampleFps;
  const flashes: Interval[] = [];
  let index = 0;
  while (index < samples.length) {
    const luma = samples[index].meanLuma;
    if (luma === undefined || luma < LOOK_THRESHOLDS.whiteFlashYavg) {
      index += 1;
      continue;
    }
    let end = index;
    while (end + 1 < samples.length &&
      samples[end + 1].meanLuma !== undefined &&
      samples[end + 1].meanLuma! >= LOOK_THRESHOLDS.whiteFlashYavg) {
      end += 1;
    }
    const startSec = samples[index].timeSec;
    const endSec = samples[end].timeSec + 1 / fps;
    const previous = index > 0 ? samples[index - 1].meanLuma : undefined;
    const next = end + 1 < samples.length ? samples[end + 1].meanLuma : undefined;
    const bounded = (previous === undefined || previous < LOOK_THRESHOLDS.whiteFlashNeighborMax) &&
      (next === undefined || next < LOOK_THRESHOLDS.whiteFlashNeighborMax);
    if (bounded && endSec - startSec <= LOOK_THRESHOLDS.whiteFlashMaxSec) {
      flashes.push({ startSec: Math.max(0, startSec - 0.5 / fps), endSec: endSec + 0.5 / fps });
    }
    index = end + 1;
  }
  return flashes;
}

/** Parse `-f framehash` output into per-frame hashes (one line per frame). */
export function parseFrameHashes(output: string): string[] {
  const hashes: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(",");
    const hash = parts[parts.length - 1]?.trim();
    if (hash && /^[0-9a-f]+$/i.test(hash)) hashes.push(hash);
  }
  return hashes;
}

/** Find runs of identical consecutive hashes at `hashSampleFps`. */
export function detectDuplicateRuns(hashes: string[], fps = LOOK_THRESHOLDS.hashSampleFps): Interval[] {
  const runs: Interval[] = [];
  let index = 0;
  while (index < hashes.length) {
    let end = index;
    while (end + 1 < hashes.length && hashes[end + 1] === hashes[index]) end += 1;
    const frames = end - index + 1;
    const startSec = index / fps;
    const endSec = (end + 1) / fps;
    if (frames >= 2 && endSec - startSec >= LOOK_THRESHOLDS.duplicateMinSec) {
      // Two identical samples are already 1/fps apart; require the whole run
      // (>=2 samples) to last at least duplicateMinSec to ignore 1-frame holds.
      runs.push({ startSec, endSec });
    }
    index = end + 1;
  }
  return runs;
}

/** Parse ffmpeg `freezedetect` events into closed intervals (EOF closes open ones). */
export function parseFreezeIntervals(stderr: string, durationSec: number): Interval[] {
  const intervals: Interval[] = [];
  let start: number | undefined;
  let duration: number | undefined;
  for (const match of stderr.matchAll(/(freeze_start|freeze_end|freeze_duration):\s*([0-9.]+)/g)) {
    const name = match[1];
    const value = Number(match[2]);
    if (name === "freeze_start") {
      start = value;
      duration = undefined;
    } else if (name === "freeze_duration") {
      duration = value;
    } else if (name === "freeze_end") {
      if (start !== undefined) intervals.push({ startSec: start, endSec: value });
      start = undefined;
      duration = undefined;
    }
  }
  if (start !== undefined) {
    const end = duration !== undefined ? start + duration : durationSec;
    intervals.push({ startSec: start, endSec: Math.max(start, Math.min(durationSec, end)) });
  }
  return intervals;
}

/** Parse ffmpeg `blackdetect` events into closed intervals (EOF closes open ones). */
export function parseBlackIntervals(stderr: string, durationSec: number): Interval[] {
  const intervals: Interval[] = [];
  let start: number | undefined;
  for (const match of stderr.matchAll(/(black_start|black_end|black_duration):\s*([0-9.]+)/g)) {
    const name = match[1];
    const value = Number(match[2]);
    if (name === "black_start") start = value;
    else if (name === "black_end" && start !== undefined) {
      intervals.push({ startSec: start, endSec: value });
      start = undefined;
    }
  }
  if (start !== undefined) intervals.push({ startSec: start, endSec: durationSec });
  return intervals;
}

async function probeVideo(ffprobe: string, file: string): Promise<{
  width: number; height: number; fps: number; durationSec: number;
}> {
  const result = await run([
    "-v", "error", "-show_streams", "-show_format", "-of", "json", file,
  ], { command: ffprobe, timeoutSec: 30 });
  if (result.code !== 0) throw new Error(`ffprobe 失败: ${result.stderr.slice(-400)}`);
  const json = JSON.parse(result.stdout || "{}") as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const stream = (json.streams ?? []).find((item) => item.codec_type === "video") ?? json.streams?.[0];
  if (!stream) throw new Error("ffprobe 未找到视频流");
  const fraction = (value: unknown): number => {
    const text = String(value ?? "");
    const [a, b] = text.split("/").map(Number);
    return b ? a / b : a || 0;
  };
  return {
    width: numberOr(stream.width, 0),
    height: numberOr(stream.height, 0),
    fps: fraction(stream.avg_frame_rate) || fraction(stream.r_frame_rate),
    durationSec: numberOr(json.format?.duration, 0) || numberOr(stream.duration, 0),
  };
}

/** Default contact-sheet sample times: evenly spaced midpoints over the range. */
export function defaultSheetTimes(durationSec: number, count: number, range?: [number, number]): number[] {
  const start = Math.max(0, Math.min(durationSec, range?.[0] ?? 0));
  const end = Math.max(start, Math.min(durationSec, range?.[1] ?? durationSec));
  const span = end - start;
  const n = Math.max(1, Math.round(count));
  if (span <= 0) return Array.from({ length: n }, () => start);
  return Array.from({ length: n }, (_, index) => {
    const fraction = n === 1 ? 0.5 : (index + 0.5) / n;
    return Math.min(durationSec, Math.max(0, start + span * fraction));
  });
}

export async function buildContactSheet(
  ffmpeg: string,
  videoPath: string,
  times: number[],
  outputDir: string,
  singleFrame: boolean,
  signal?: AbortSignal,
): Promise<string> {
  fs.mkdirSync(outputDir, { recursive: true });
  const framesDir = path.join(outputDir, "frames");
  fs.mkdirSync(framesDir, { recursive: true });
  const widthFilter = singleFrame
    ? `scale='if(gte(iw,ih),min(iw,${LOOK_THRESHOLDS.singleFrameEdge}),-2)':'if(gte(iw,ih),-2,min(ih,${LOOK_THRESHOLDS.singleFrameEdge}))'`
    : `scale=${LOOK_THRESHOLDS.sheetCellWidth}:-2`;
  for (let index = 0; index < times.length; index += 1) {
    const frameFile = path.join(framesDir, `frame-${String(index + 1).padStart(3, "0")}.jpg`);
    const result = await run([
      "-y", "-ss", Math.max(0, times[index]).toFixed(3), "-i", videoPath,
      "-frames:v", "1", "-vf", widthFilter, "-q:v", "3", frameFile,
    ], { command: ffmpeg, timeoutSec: 40, signal });
    if (result.code !== 0 || !fs.existsSync(frameFile)) {
      throw new Error(`抽帧失败 (t=${times[index].toFixed(2)}s): ${result.stderr.slice(-300)}`);
    }
  }
  const sheetPath = path.join(outputDir, "sheet.jpg");
  if (times.length === 1) {
    fs.copyFileSync(path.join(framesDir, "frame-001.jpg"), sheetPath);
    return sheetPath;
  }
  const cols = Math.min(4, times.length);
  const rows = Math.ceil(times.length / cols);
  const tiled = await run([
    "-y", "-framerate", "1", "-start_number", "1",
    "-i", path.join(framesDir, "frame-%03d.jpg"),
    "-vf", `tile=${cols}x${rows}:padding=4:margin=4:color=black`,
    "-frames:v", "1", "-q:v", "3", sheetPath,
  ], { command: ffmpeg, timeoutSec: 60, signal });
  if (tiled.code !== 0 || !fs.existsSync(sheetPath)) {
    throw new Error(`联系表生成失败: ${tiled.stderr.slice(-400)}`);
  }
  return sheetPath;
}

export interface TemporalDefects {
  frames: LookFrameTime[];
  flashes: Interval[];
  duplicateRuns: Interval[];
  issues: LookIssue[];
  checks: Array<{ name: string; passed: boolean; detail?: string }>;
}

/**
 * Run the two "temporal" look scans shared by `look` and `video-eval`:
 * white-flash (mean luma spikes at 4 fps) and duplicate-frame runs
 * (downscaled framehash at 2 fps). Pure read-only ffmpeg passes.
 */
export async function scanTemporalDefects(
  videoPath: string,
  options: { ffmpegPath?: string; timeoutSec?: number; signal?: AbortSignal } = {},
  runner: FfmpegRunner = run,
): Promise<TemporalDefects> {
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
  const timeoutSec = options.timeoutSec ?? 300;
  const issues: LookIssue[] = [];
  const checks: Array<{ name: string; passed: boolean; detail?: string }> = [];

  const lumaRun = await runner([
    "-hide_banner", "-nostats", "-i", videoPath, "-an",
    "-vf", `fps=${LOOK_THRESHOLDS.lumaSampleFps},scale=64:36,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`,
    "-f", "null", "-",
  ], { command: ffmpeg, timeoutSec, signal: options.signal });
  const frames = parseLumaSamples(lumaRun.stdout, LOOK_THRESHOLDS.lumaSampleFps);
  const flashes = detectWhiteFlashes(frames);
  for (const flash of flashes) {
    issues.push({
      code: "white-flash",
      severity: "warning",
      message: `检测到白闪 ${flash.startSec.toFixed(2)}s–${flash.endSec.toFixed(2)}s（平均亮度骤升）`,
      startSec: flash.startSec,
      endSec: flash.endSec,
    });
  }
  checks.push({
    name: "no_white_flash",
    passed: flashes.length === 0,
    detail: flashes.length ? `white flashes=${flashes.length}` : "no white flashes",
  });

  const hashRun = await runner([
    "-hide_banner", "-nostats", "-i", videoPath, "-an",
    "-vf", `fps=${LOOK_THRESHOLDS.hashSampleFps},scale=32:18,format=gray`,
    "-f", "framehash", "-hash", "md5", "-",
  ], { command: ffmpeg, timeoutSec, signal: options.signal });
  const hashes = parseFrameHashes(hashRun.stdout);
  const duplicateRuns = detectDuplicateRuns(hashes);
  for (const dup of duplicateRuns) {
    issues.push({
      code: "duplicate-frames",
      severity: "warning",
      message: `检测到重复/近乎相同画面 ${dup.startSec.toFixed(2)}s–${dup.endSec.toFixed(2)}s（可能卡帧）`,
      startSec: dup.startSec,
      endSec: dup.endSec,
    });
  }
  checks.push({
    name: "no_duplicate_frames",
    passed: duplicateRuns.length === 0,
    detail: duplicateRuns.length ? `duplicate runs=${duplicateRuns.length}` : "no duplicate runs",
  });

  return { frames, flashes, duplicateRuns, issues, checks };
}

/**
 * Inspect a finished video: contact sheet, white flashes, duplicate frames,
 * long stills, black spans and loudness. Never throws for media defects; only
 * throws when probing/ffmpeg itself is unusable.
 */
export async function lookVideoFile(
  videoPath: string,
  options: LookVideoOptions,
  runner: FfmpegRunner = run,
): Promise<LookVideoResult> {
  if (!fs.existsSync(videoPath)) throw new Error(`视频文件不存在: ${videoPath}`);
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";
  const ffprobe = options.ffprobePath || process.env.FFPROBE_PATH || "ffprobe";
  const probe = await probeVideo(ffprobe, videoPath);
  const durationSec = probe.durationSec;
  const timeoutSec = options.timeoutSec ?? 300;
  const issues: LookIssue[] = [];
  const checks: Array<{ name: string; passed: boolean; detail?: string }> = [];

  // 1. Contact sheet at explicit times or default midpoints.
  const count = Math.max(1, Math.min(48, Math.round(options.count ?? 12)));
  const times = (options.timesSec?.length
    ? options.timesSec.map((t) => Math.max(0, Math.min(durationSec, Number(t)))).filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
    : defaultSheetTimes(durationSec, count, options.range));
  let sheetPath: string | undefined;
  if (!options.noSheet && times.length) {
    sheetPath = await buildContactSheet(ffmpeg, videoPath, times, options.outputDir, times.length === 1, options.signal);
  }

  // 2 + 3. Temporal defect scans (white flash, duplicate frames) — shared with video-eval.
  const temporal = await scanTemporalDefects(
    videoPath,
    { ffmpegPath: ffmpeg, timeoutSec, signal: options.signal },
    runner,
  );
  const frames = temporal.frames;
  issues.push(...temporal.issues);
  checks.push(...temporal.checks);

  // 4. Long stills + black spans (single ffmpeg pass on the full-resolution stream).
  const detectRun = await runner([
    "-hide_banner", "-nostats", "-i", videoPath, "-an",
    "-vf", `freezedetect=n=${LOOK_THRESHOLDS.freezeNoise}:d=${LOOK_THRESHOLDS.stillMinSec},blackdetect=d=0.3:pix_th=${LOOK_THRESHOLDS.blackPixelThreshold}`,
    "-f", "null", "-",
  ], { command: ffmpeg, timeoutSec, signal: options.signal });
  const stills = parseFreezeIntervals(detectRun.stderr, durationSec)
    .filter((interval) => interval.endSec - interval.startSec >= LOOK_THRESHOLDS.stillMinSec);
  for (const still of stills) {
    issues.push({
      code: "long-still",
      severity: "warning",
      message: `检测到长时间静止 ${still.startSec.toFixed(1)}s–${still.endSec.toFixed(1)}s（≥${LOOK_THRESHOLDS.stillMinSec}s 画面冻结）`,
      startSec: still.startSec,
      endSec: still.endSec,
    });
  }
  checks.push({
    name: "no_long_still",
    passed: stills.length === 0,
    detail: stills.length ? `stills=${stills.length}` : `no still ≥ ${LOOK_THRESHOLDS.stillMinSec}s`,
  });
  const blacks = parseBlackIntervals(detectRun.stderr, durationSec)
    .filter((interval) => interval.endSec - interval.startSec >= LOOK_THRESHOLDS.blackMinSec);
  for (const black of blacks) {
    issues.push({
      code: "black-frames",
      severity: "warning",
      message: `检测到黑屏 ${black.startSec.toFixed(2)}s–${black.endSec.toFixed(2)}s（≥${LOOK_THRESHOLDS.blackMinSec}s）`,
      startSec: black.startSec,
      endSec: black.endSec,
    });
  }
  checks.push({
    name: "no_black_spans",
    passed: blacks.length === 0,
    detail: blacks.length ? `black spans=${blacks.length}` : "no black spans",
  });

  // 5. Loudness (EBU R128) when there is an audio stream.
  const hasAudio = await hasAudioStreamUse(ffprobe, videoPath).catch(() => false);
  let loudness: LookVideoResult["loudness"];
  let audio: LookAudioReport | undefined;
  if (hasAudio) {
    const measured = await measureLoudness(videoPath, {
      ffmpegPath: ffmpeg,
      target: DEFAULT_LOUDNESS_TARGET,
      timeoutSec,
    }).catch(() => null);
    if (measured) {
      const withinTarget =
        Math.abs(measured.integratedLufs - DEFAULT_LOUDNESS_TARGET.targetLufs) <= 3 &&
        measured.truePeakDb <= -0.5;
      loudness = {
        ...measured,
        targetLufs: DEFAULT_LOUDNESS_TARGET.targetLufs,
        withinTarget,
      };
      checks.push({
        name: "loudness",
        passed: withinTarget,
        detail: `integrated=${measured.integratedLufs.toFixed(1)} LUFS truePeak=${measured.truePeakDb.toFixed(1)} dBTP`,
      });
      if (!withinTarget) {
        issues.push({
          code: "loudness",
          severity: "warning",
          message: `响度不在目标范围（${measured.integratedLufs.toFixed(1)} LUFS / ${measured.truePeakDb.toFixed(1)} dBTP，目标 ${DEFAULT_LOUDNESS_TARGET.targetLufs} LUFS / ${DEFAULT_LOUDNESS_TARGET.truePeakDb} dBTP）`,
        });
      }
    }

    // Audio signal diagnostics: noise floor / RMS / peak + spectrogram image.
    const signal = await measureAudioSignal(videoPath, {
      ffmpegPath: ffmpeg,
      timeoutSec,
      signal: options.signal,
    }).catch(() => null);
    const spectrumPath = path.join(options.outputDir, "spectrum.png");
    const spectrumOk = await writeSpectrumImage(videoPath, spectrumPath, {
      ffmpegPath: ffmpeg,
      timeoutSec,
      signal: options.signal,
    }).catch(() => false);
    let enhanced: LookAudioReport["enhanced"];
    const enhance = normalizeAudioEnhance(options.audioEnhance);
    if (enhance) {
      const enhancedStats = await measureAudioSignal(videoPath, {
        ffmpegPath: ffmpeg,
        timeoutSec,
        af: enhance.filter,
        signal: options.signal,
      }).catch(() => null);
      if (enhancedStats) {
        enhanced = {
          preset: enhance.preset,
          filter: enhance.filter,
          ...(enhancedStats.noiseFloorDb !== undefined ? { noiseFloorDb: enhancedStats.noiseFloorDb } : {}),
          ...(enhancedStats.rmsLevelDb !== undefined ? { rmsLevelDb: enhancedStats.rmsLevelDb } : {}),
          ...(enhancedStats.peakLevelDb !== undefined ? { peakLevelDb: enhancedStats.peakLevelDb } : {}),
        };
      }
    }
    const audioReport: LookAudioReport = {
      ...(signal?.noiseFloorDb !== undefined ? { noiseFloorDb: signal.noiseFloorDb } : {}),
      ...(signal?.rmsLevelDb !== undefined ? { rmsLevelDb: signal.rmsLevelDb } : {}),
      ...(signal?.peakLevelDb !== undefined ? { peakLevelDb: signal.peakLevelDb } : {}),
      ...(spectrumOk ? { spectrumPath } : {}),
      ...(enhanced ? { enhanced } : {}),
    };
    if (Object.keys(audioReport).length) audio = audioReport;
    if (signal) {
      checks.push({
        name: "audio_signal",
        passed: true,
        detail: `noiseFloor=${signal.noiseFloorDb?.toFixed(1) ?? "n/a"} dB rms=${signal.rmsLevelDb?.toFixed(1) ?? "n/a"} dB peak=${signal.peakLevelDb?.toFixed(1) ?? "n/a"} dB`,
      });
    }
  }

  // Frames list returns sampled times + luma at the sheet times when available.
  const lumaByTime = new Map(frames.map((sample) => [sample.timeSec.toFixed(2), sample.meanLuma]));
  const outputFrames: LookFrameTime[] = times.map((timeSec) => ({
    timeSec: Math.round(timeSec * 100) / 100,
    meanLuma: lumaByTime.get((Math.round(timeSec * LOOK_THRESHOLDS.lumaSampleFps) / LOOK_THRESHOLDS.lumaSampleFps).toFixed(2)),
  }));

  return {
    ok: issues.every((issue) => issue.severity !== "error"),
    durationSec,
    width: probe.width,
    height: probe.height,
    fps: probe.fps,
    hasAudio,
    ...(sheetPath ? { sheetPath } : {}),
    frameTimes: outputFrames.map((frame) => frame.timeSec),
    frames: outputFrames,
    issues,
    checks,
    ...(loudness ? { loudness } : {}),
    ...(audio ? { audio } : {}),
    generatedAt: new Date().toISOString(),
  };
}

/** Validate a VideogenPlan's structural continuity (durations, narration, clips). */
export function checkPlanStructure(plan: Pick<VideogenPlan, "scenes">): LookIssue[] {
  const issues: LookIssue[] = [];
  if (!Array.isArray(plan.scenes) || plan.scenes.length === 0) {
    return [{ code: "plan-structure", severity: "error", message: "分镜没有任何场景" }];
  }
  const seen = new Set<number>();
  let expectedIndex = 0;
  let cumulativeSec = 0;
  for (const [position, scene] of plan.scenes.entries()) {
    const index = Number.isFinite(Number(scene.index)) ? Number(scene.index) : position;
    if (seen.has(index)) {
      issues.push({ code: "plan-structure", severity: "error", message: `场景序号重复: ${index}` });
    }
    if (index !== expectedIndex) {
      issues.push({
        code: "plan-structure",
        severity: "warning",
        message: `场景序号不连续：期望 ${expectedIndex}，实际 ${index}（位置 ${position + 1}）`,
      });
      expectedIndex = index + 1;
    } else {
      expectedIndex += 1;
    }
    seen.add(index);
    const duration = Number(scene.durationSec);
    if (!Number.isFinite(duration) || duration <= 0) {
      issues.push({
        code: "plan-structure",
        severity: "error",
        message: `第 ${index + 1} 镜时长无效（${String(scene.durationSec)}）；场景时长必须为正数秒`,
      });
    } else {
      // 20ms continuity guard: warn on implausibly tiny/fragmented shots.
      if (duration < 0.2) {
        issues.push({
          code: "plan-structure",
          severity: "warning",
          message: `第 ${index + 1} 镜时长过短（${duration.toFixed(3)}s），可能导致时间轴断裂/闪切`,
          startSec: cumulativeSec,
          endSec: cumulativeSec + duration,
        });
      }
      const narration = String(scene.narration ?? "").trim();
      if (narration) {
        const charsPerSec = narration.length / duration;
        if (duration >= 1.5 && charsPerSec > 8) {
          issues.push({
            code: "plan-structure",
            severity: "warning",
            message: `第 ${index + 1} 镜旁白偏长（${narration.length} 字/${duration.toFixed(1)}s≈${charsPerSec.toFixed(1)} 字/秒），可能口播赶读`,
            startSec: cumulativeSec,
            endSec: cumulativeSec + duration,
          });
        } else if (duration >= 3 && charsPerSec < 0.8) {
          issues.push({
            code: "plan-structure",
            severity: "warning",
            message: `第 ${index + 1} 镜旁白偏短（${narration.length} 字/${duration.toFixed(1)}s），可能出现长静默/漂移`,
            startSec: cumulativeSec,
            endSec: cumulativeSec + duration,
          });
        }
      }
      cumulativeSec += duration;
    }
    if (!String(scene.narration ?? "").trim()) {
      issues.push({
        code: "plan-structure",
        severity: "error",
        message: `第 ${index + 1} 镜缺少旁白文本，渲染后将出现无声段落`,
      });
    }
  }
  // Total duration sanity.
  if (cumulativeSec > 0 && cumulativeSec < 0.5) {
    issues.push({ code: "plan-structure", severity: "warning", message: `分镜总时长过短（${cumulativeSec.toFixed(3)}s）` });
  }
  return issues;
}

export interface LookServiceRequest {
  count?: number;
  timesSec?: number[];
  range?: [number, number];
  noSheet?: boolean;
  /** Optional enhancement preset to preview in the audio report (read-only). */
  audioEnhance?: AudioEnhanceSetting;
}

/**
 * Nest service wrapper: resolves the data-dir look folder (`<data>/look/<uuid>/`)
 * and converts the contact-sheet path to a `/api/files/look/...` URL that the
 * existing files controller serves.
 */
@Injectable()
export class LookService {
  constructor(
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  async lookVideo(videoPath: string, request: LookServiceRequest = {}): Promise<LookVideoResult> {
    const dataDir = path.dirname(this.storage.uploadDir());
    const id = crypto.randomUUID();
    const outputDir = path.join(dataDir, "look", id);
    fs.mkdirSync(outputDir, { recursive: true });
    const result = await lookVideoFile(videoPath, {
      ffmpegPath: this.settings.settings.ffmpegPath,
      ffprobePath: this.settings.settings.ffprobePath || "ffprobe",
      outputDir,
      count: request.count,
      timesSec: request.timesSec,
      range: request.range,
      noSheet: request.noSheet,
      audioEnhance: request.audioEnhance,
    });
    if (result.sheetPath) {
      const relative = path.relative(dataDir, result.sheetPath).split(path.sep).join("/");
      result.sheetUrl = `/api/files/${relative}`;
    }
    if (result.audio?.spectrumPath) {
      const relative = path.relative(dataDir, result.audio.spectrumPath).split(path.sep).join("/");
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
        result.audio.spectrumUrl = `/api/files/${relative}`;
      }
    }
    return result;
  }
}
