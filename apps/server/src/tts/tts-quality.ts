import { run } from "../render/ffmpeg.utils";

/**
 * Machine checks for synthesized speech.
 *
 * Every TTS segment must decode, be long enough for the text it speaks and
 * actually contain audible sound BEFORE it is cached or the next segment
 * starts. The thresholds are deliberately loose: they catch broken, empty,
 * silent or truncated output, not stylistic differences between voices.
 * They can be tuned through INDEXTTS2_* env vars.
 */

export interface AudioInspection {
  codec?: string;
  sampleRate?: number;
  channels?: number;
  durationSec: number;
  /** Mean loudness from ffmpeg volumedetect; undefined when it cannot be measured. */
  meanVolumeDb?: number;
  /** Peak loudness; > 0 dB means the segment clipped. */
  maxVolumeDb?: number;
  /** Silence before the first audible sample (silencedetect, same decode pass). */
  leadingSilenceSec?: number;
  /** Silence after the last audible sample. */
  trailingSilenceSec?: number;
  /** EBU R128 integrated loudness (LUFS), the broadcast/web speech standard. */
  integratedLufs?: number;
  /** EBU R128 true peak (dBTP). */
  truePeakDb?: number;
  /** EBU R128 loudness range (LU). */
  loudnessRange?: number;
}

export interface QualityIssue {
  code: string;
  message: string;
}

export interface SegmentCheck {
  ok: boolean;
  /** Blocking problems: the segment must not be cached or continued from. */
  issues: QualityIssue[];
  /** Non-blocking observations (e.g. hot peaks) worth surfacing in the job. */
  warnings: QualityIssue[];
  inspection: AudioInspection;
}

export interface SegmentExpectations {
  /** Characters the segment is supposed to speak (used for duration bounds). */
  textChars: number;
  /** Required container properties (e.g. mp3, 48 kHz, mono). */
  format?: { codec?: string; sampleRate?: number; channels?: number };
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return Math.min(max, raw);
}

/**
 * Fastest believable speech rate (characters per second). Used as the lower
 * duration bound: a 800-character segment below 32 s is almost certainly cut
 * off. Real narration is ~4-6 chars/s, so this only flags broken output.
 */
export function maxCharsPerSecond(): number {
  return envNumber("INDEXTTS2_MAX_CHARS_PER_SEC", 25, 1, 200);
}

/** Slowest believable speech rate bound: duration > chars * this + 10 s is a runaway. */
export function maxSecPerChar(): number {
  return envNumber("INDEXTTS2_MAX_SEC_PER_CHAR", 2, 0.1, 60);
}

/** Mean loudness under which a segment is treated as silence. */
export function minMeanVolumeDb(): number {
  return envNumber("INDEXTTS2_MIN_MEAN_VOLUME_DB", -45, -90, 0);
}

/** Extra synthesis attempts when a segment fails the quality gate. */
export function qualityRetries(): number {
  return Math.floor(envNumber("INDEXTTS2_QUALITY_RETRIES", 2, 0, 10));
}

/** Probe format/duration and measure loudness by decoding the file once. */
export async function inspectAudio(filePath: string): Promise<AudioInspection> {
  const ffprobePath = process.env.FFPROBE_PATH || "ffprobe";
  const probe = await run(
    [
      "-v", "error",
      "-select_streams", "a:0",
      "-show_entries", "stream=codec_name,sample_rate,channels:format=duration",
      "-of", "json",
      filePath,
    ],
    { command: ffprobePath, timeoutSec: 30 },
  );
  if (probe.code !== 0) {
    throw new Error(`音频无法解码（${filePath}）: ${(probe.stderr || probe.stdout).slice(-300)}`);
  }
  let parsed: { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> } = {};
  try {
    parsed = JSON.parse(probe.stdout) as typeof parsed;
  } catch {
    // Fall through to the "no audio stream" error below.
  }
  const stream = parsed.streams?.[0];
  if (!stream) throw new Error(`音频没有音轨（${filePath}）`);
  const rawDuration = Number(stream.duration ?? parsed.format?.duration);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

  const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
  // One decode pass measures loudness and edge silence together.
  const silenceDb = envNumber("INDEXTTS2_SILENCE_CHECK_DB", -40, -90, -5);
  const silenceMinSec = envNumber("INDEXTTS2_SILENCE_CHECK_MIN_MS", 300, 50, 5000) / 1000;
  const volume = await run(
    [
      "-hide_banner", "-nostats", "-i", filePath,
      "-af",
      `volumedetect,silencedetect=noise=${silenceDb}dB:d=${silenceMinSec},` +
        "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
      "-f", "null", "-",
    ],
    { command: ffmpegPath, timeoutSec: 600 },
  );
  const meanMatch = /mean_volume:\s*(-?\d+(?:\.\d+)?) dB/.exec(volume.stderr);
  const maxMatch = /max_volume:\s*(-?\d+(?:\.\d+)?) dB/.exec(volume.stderr);
  // loudnorm prints its measured input stats as a small JSON object.
  const lufsMatch = /"input_i"\s*:\s*"(-?\d+(?:\.\d+)?)"/.exec(volume.stderr);
  const truePeakMatch = /"input_tp"\s*:\s*"(-?\d+(?:\.\d+)?)"/.exec(volume.stderr);
  const lraMatch = /"input_lra"\s*:\s*"(-?\d+(?:\.\d+)?)"/.exec(volume.stderr);
  const starts = [...volume.stderr.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const ends = [...volume.stderr.matchAll(/silence_end:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  let leadingSilenceSec: number | undefined;
  let trailingSilenceSec: number | undefined;
  if (starts.length) {
    if (starts[0] <= 0.05) {
      leadingSilenceSec = ends.length ? ends[0] : durationSec;
    }
    const lastStart = starts[starts.length - 1];
    const lastEnd = ends.length >= starts.length ? ends[starts.length - 1] : undefined;
    // Silence reaching EOF has no silence_end line.
    if (lastStart > 0 && (lastEnd === undefined || lastEnd >= durationSec - 0.05)) {
      trailingSilenceSec = Math.max(0, durationSec - lastStart);
    }
  }

  return {
    codec: stream.codec_name === undefined ? undefined : String(stream.codec_name),
    sampleRate: stream.sample_rate === undefined ? undefined : Number(stream.sample_rate),
    channels: stream.channels === undefined ? undefined : Number(stream.channels),
    durationSec,
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : undefined,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : undefined,
    leadingSilenceSec,
    trailingSilenceSec,
    integratedLufs: lufsMatch ? Number(lufsMatch[1]) : undefined,
    truePeakDb: truePeakMatch ? Number(truePeakMatch[1]) : undefined,
    loudnessRange: lraMatch ? Number(lraMatch[1]) : undefined,
  };
}

/** Decide whether one synthesized segment is good enough to cache/continue. */
export function validateSegment(inspection: AudioInspection, expect: SegmentExpectations): SegmentCheck {
  const issues: QualityIssue[] = [];
  const warnings: QualityIssue[] = [];
  const chars = Math.max(0, Math.floor(expect.textChars));

  if (!(inspection.durationSec > 0.05)) {
    issues.push({ code: "empty", message: "音频为空或时长为 0" });
  } else {
    const minSec = Math.max(0.2, chars / maxCharsPerSecond());
    if (inspection.durationSec < minSec) {
      issues.push({
        code: "too-short",
        message: `时长 ${inspection.durationSec.toFixed(2)}s 明显短于文本（${chars} 字，至少 ${minSec.toFixed(2)}s），疑似截断`,
      });
    }
    const maxSec = chars * maxSecPerChar() + 10;
    if (inspection.durationSec > maxSec) {
      issues.push({
        code: "too-long",
        message: `时长 ${inspection.durationSec.toFixed(2)}s 远超文本长度（${chars} 字，上限 ${maxSec.toFixed(2)}s），疑似异常输出`,
      });
    }
  }

  if (inspection.meanVolumeDb === undefined) {
    issues.push({ code: "no-loudness", message: "无法测量响度" });
  } else if (inspection.meanVolumeDb < minMeanVolumeDb()) {
    issues.push({
      code: "silent",
      message: `平均响度 ${inspection.meanVolumeDb.toFixed(1)} dB 低于 ${minMeanVolumeDb().toFixed(1)} dB，疑似静音或近乎无声`,
    });
  }
  if (inspection.maxVolumeDb !== undefined && inspection.maxVolumeDb > -0.1) {
    warnings.push({ code: "clipping", message: `峰值 ${inspection.maxVolumeDb.toFixed(1)} dB，可能削波` });
  }
  // EBU R128: speech for web/video sits around -16 LUFS with true peak <= -1 dBTP.
  if (inspection.integratedLufs !== undefined) {
    const target = envNumber("INDEXTTS2_TARGET_LUFS", -16, -30, -8);
    const tolerance = envNumber("INDEXTTS2_LUFS_TOLERANCE", 6, 1, 20);
    if (Math.abs(inspection.integratedLufs - target) > tolerance) {
      warnings.push({
        code: "loudness",
        message: `整体响度 ${inspection.integratedLufs.toFixed(1)} LUFS 偏离目标 ${target}±${tolerance} LUFS`,
      });
    }
  }
  if (inspection.truePeakDb !== undefined && inspection.truePeakDb > -1) {
    warnings.push({
      code: "true-peak",
      message: `真峰值 ${inspection.truePeakDb.toFixed(1)} dBTP 高于 -1 dBTP，可能削波`,
    });
  }
  // Edge silence is a warning, not a gate: trimming (INDEXTTS2_TRIM_SILENCE_DB)
  // normally keeps it near the padding, but a bad threshold should be visible.
  const maxEdgeSilence = envNumber("INDEXTTS2_MAX_EDGE_SILENCE_SEC", 1.5, 0.1, 30);
  if (inspection.leadingSilenceSec !== undefined && inspection.leadingSilenceSec > maxEdgeSilence) {
    warnings.push({
      code: "edge-silence",
      message: `开头静音 ${inspection.leadingSilenceSec.toFixed(2)}s 超过 ${maxEdgeSilence.toFixed(2)}s，请检查静音裁剪阈值`,
    });
  }
  if (inspection.trailingSilenceSec !== undefined && inspection.trailingSilenceSec > maxEdgeSilence) {
    warnings.push({
      code: "edge-silence",
      message: `结尾静音 ${inspection.trailingSilenceSec.toFixed(2)}s 超过 ${maxEdgeSilence.toFixed(2)}s，请检查静音裁剪阈值`,
    });
  }

  if (expect.format) {
    if (expect.format.codec && inspection.codec && inspection.codec !== expect.format.codec) {
      issues.push({
        code: "codec",
        message: `编码为 ${inspection.codec}，期望 ${expect.format.codec}`,
      });
    }
    if (expect.format.sampleRate && inspection.sampleRate && inspection.sampleRate !== expect.format.sampleRate) {
      issues.push({
        code: "sample-rate",
        message: `采样率为 ${inspection.sampleRate} Hz，期望 ${expect.format.sampleRate} Hz`,
      });
    }
    if (expect.format.channels && inspection.channels && inspection.channels !== expect.format.channels) {
      issues.push({
        code: "channels",
        message: `声道数为 ${inspection.channels}，期望 ${expect.format.channels}`,
      });
    }
  }

  return { ok: issues.length === 0, issues, warnings, inspection };
}

/** Check the final merged clip against the sum of its validated segments. */
export function validateMergedAudio(inspection: AudioInspection, expectedDurationSec: number): SegmentCheck {
  const issues: QualityIssue[] = [];
  const warnings: QualityIssue[] = [];
  if (!(inspection.durationSec > 0.05)) {
    issues.push({ code: "empty", message: "合并音频为空或时长为 0" });
  } else {
    const tolerance = Math.max(2, expectedDurationSec * 0.05);
    if (Math.abs(inspection.durationSec - expectedDurationSec) > tolerance) {
      issues.push({
        code: "duration-mismatch",
        message: `合并时长 ${inspection.durationSec.toFixed(2)}s 与分段总和 ${expectedDurationSec.toFixed(2)}s 不一致（容差 ${tolerance.toFixed(2)}s）`,
      });
    }
  }
  if (inspection.meanVolumeDb === undefined) {
    issues.push({ code: "no-loudness", message: "无法测量合并音频响度" });
  } else if (inspection.meanVolumeDb < minMeanVolumeDb()) {
    issues.push({
      code: "silent",
      message: `合并音频平均响度 ${inspection.meanVolumeDb.toFixed(1)} dB 低于 ${minMeanVolumeDb().toFixed(1)} dB`,
    });
  }
  if (inspection.maxVolumeDb !== undefined && inspection.maxVolumeDb > -0.1) {
    warnings.push({ code: "clipping", message: `合并音频峰值 ${inspection.maxVolumeDb.toFixed(1)} dB，可能削波` });
  }
  if (inspection.integratedLufs !== undefined) {
    const target = envNumber("INDEXTTS2_TARGET_LUFS", -16, -30, -8);
    if (Math.abs(inspection.integratedLufs - target) > 2) {
      warnings.push({
        code: "loudness",
        message: `合并音频响度 ${inspection.integratedLufs.toFixed(1)} LUFS 偏离目标 ${target} LUFS（±2）`,
      });
    }
  }
  return { ok: issues.length === 0, issues, warnings, inspection };
}

/** One-line, user-facing summary of blocking issues. */
export function describeIssues(check: SegmentCheck): string {
  return check.issues.map((issue) => `${issue.code}: ${issue.message}`).join("；");
}
