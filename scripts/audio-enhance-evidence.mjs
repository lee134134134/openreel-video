#!/usr/bin/env node
/**
 * Reproducible audio-enhancement evidence (docs/openfilm-borrow-todo.md P1-3-4).
 *
 * Builds a deterministic noisy 220 Hz "voice-like" fixture with FFmpeg, then
 * renders every local audioEnhance preset (same filter strings as
 * apps/server/src/render/audio-enhance.util.ts) and records:
 *   - EBU R128 integrated loudness / LRA / true peak (ffmpeg ebur128)
 *   - astats noise floor / RMS / peak (Overall block)
 *   - log-scale spectrogram PNGs (showspectrumpic)
 *   - listenable raw + processed samples (wav / mp3) for subjective review
 *
 * Usage: node scripts/audio-enhance-evidence.mjs [--out DIR] [--ffmpeg PATH]
 * Default out dir: /tmp/openreel-audio-enhance-evidence (media is not committed).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return fallback;
}

const FFMPEG = argValue("--ffmpeg", process.env.FFMPEG_PATH || "ffmpeg");
const OUT_DIR = path.resolve(argValue("--out", "/tmp/openreel-audio-enhance-evidence"));

const PRESET_FILTERS = {
  voice:
    "highpass=f=80,afftdn=nr=12:nf=-35:tn=1,equalizer=f=220:t=q:w=1:g=-1.5,equalizer=f=3000:t=q:w=1.2:g=2.5",
  "voice-strong":
    "highpass=f=90,afftdn=nr=18:nf=-32:tn=1,equalizer=f=220:t=q:w=1:g=-2,equalizer=f=3000:t=q:w=1.2:g=3.5,equalizer=f=6500:t=q:w=1.5:g=1.5",
  denoise: "afftdn=nr=12:nf=-35:tn=1",
};
const LOUDNORM = "loudnorm=I=-14:TP=-1:LRA=11";
const A_RESAMPLE = "aresample=48000";

function runFfmpeg(argv) {
  const result = spawnSync(FFMPEG, ["-hide_banner", "-nostats", ...argv], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed (${result.status}): ${argv.join(" ")}\n${(result.stderr ?? "").slice(-1500)}`);
  }
  return result;
}

function numberOrUndefined(text) {
  const value = String(text ?? "").trim().toLowerCase();
  if (!value || value === "-inf" || value === "inf" || value === "nan") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function measureEbur128(file) {
  const result = runFfmpeg(["-i", file, "-vn", "-filter_complex", "ebur128=peak=true", "-f", "null", "-"]);
  const stderr = result.stderr ?? "";
  const blocks = stderr.split(/Integrated loudness:/);
  const last = blocks[blocks.length - 1] ?? "";
  const integrated = numberOrUndefined(/I:\s*(-?[0-9.]+|-inf)\s*LUFS/.exec(last)?.[1]);
  const lra = numberOrUndefined(/LRA:\s*([0-9.]+|-inf)\s*LU/.exec(last)?.[1]);
  const truePeak = numberOrUndefined(/Peak:\s*(-?[0-9.]+|-inf)\s*dBFS/.exec(last)?.[1]);
  if (integrated === undefined || lra === undefined || truePeak === undefined) {
    throw new Error(`could not parse ebur128 summary for ${file}`);
  }
  return { integratedLufs: integrated, lra, truePeakDb: truePeak };
}

function measureAstats(file) {
  const result = runFfmpeg([
    "-i", file, "-vn", "-af", "astats=metadata=0:reset=0", "-f", "null", "-",
  ]);
  const lines = (result.stderr ?? "").split(/\r?\n/);
  let overall = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/\bOverall\b/.test(lines[index])) overall = index;
  }
  if (overall < 0) throw new Error(`astats Overall block missing for ${file}`);
  const parsed = {};
  for (const line of lines.slice(overall + 1)) {
    const match = /\]\s*([^:]+):\s*(-?[0-9.eE+-]+|-inf|inf|nan)\s*$/.exec(line.trim());
    if (!match) continue;
    const label = match[1].trim();
    const value = numberOrUndefined(match[2]);
    if (value === undefined) continue;
    if (label === "Peak level dB") parsed.peakLevelDb = value;
    else if (label === "RMS level dB") parsed.rmsLevelDb = value;
    else if (label === "RMS peak dB") parsed.rmsPeakDb = value;
    else if (label === "Noise floor dB") parsed.noiseFloorDb = value;
  }
  return parsed;
}

function writeSpectrum(file, png) {
  runFfmpeg(["-y", "-loglevel", "error", "-i", file, "-vn", "-lavfi", "showspectrumpic=s=640x240:legend=1:scale=log", "-frames:v", "1", png]);
  return { path: png, bytes: fs.statSync(png).size };
}

function round(value, digits = 2) {
  return typeof value === "number" ? Math.round(value * 10 ** digits) / 10 ** digits : value;
}

function analyze(file, label, spectrumFile) {
  const ebur128 = measureEbur128(file);
  const astats = measureAstats(file);
  const spectrum = writeSpectrum(file, spectrumFile);
  return {
    label,
    file,
    bytes: fs.statSync(file).size,
    ebur128,
    astats,
    spectrum,
  };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const version = runFfmpeg(["-version"]).stdout.split(/\r?\n/)[0].trim();

// 1. Deterministic noisy voice-like fixture: 50 Hz hum + 220 Hz + harmonics + 3 kHz + white noise.
const raw = path.join(OUT_DIR, "raw.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi", "-i", "sine=frequency=50:sample_rate=48000:duration=8",
  "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=8",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
  "-f", "lavfi", "-i", "sine=frequency=3000:sample_rate=48000:duration=8",
  "-f", "lavfi", "-i", "anoisesrc=color=white:amplitude=0.05:sample_rate=48000:duration=8:seed=42",
  "-filter_complex",
  "[0:a]volume=-16dB[hum];[1:a]volume=-18dB,tremolo=f=2.5:d=0.55[tone];" +
    "[2:a]volume=-36dB[h2];[3:a]volume=-42dB[h3];" +
    "[tone][h2][h3][4:a][hum]amix=inputs=5:duration=longest:normalize=0,volume=-8dB[a]",
  "-map", "[a]", "-ac", "1", "-c:a", "pcm_s16le", raw,
]);

// 2. Preset outputs: voice-only (no loudnorm, isolates denoise/EQ), then each preset + loudnorm.
const samples = [];
samples.push(analyze(raw, "raw (before)", path.join(OUT_DIR, "spectrum-raw.png")));

const voiceOnly = path.join(OUT_DIR, "voice-only.wav");
runFfmpeg(["-y", "-i", raw, "-vn", "-af", PRESET_FILTERS.voice, "-ac", "1", "-c:a", "pcm_s16le", voiceOnly]);
samples.push(analyze(voiceOnly, "voice preset only (no loudnorm)", path.join(OUT_DIR, "spectrum-voice-only.png")));

for (const preset of ["voice", "voice-strong", "denoise"]) {
  const output = path.join(OUT_DIR, `${preset}-final.mp3`);
  runFfmpeg([
    "-y", "-i", raw, "-vn",
    "-af", `${PRESET_FILTERS[preset]},${LOUDNORM},${A_RESAMPLE}`,
    "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", output,
  ]);
  samples.push(analyze(output, `${preset} + loudnorm -14 LUFS`, path.join(OUT_DIR, `spectrum-${preset}-final.png`)));
}

const rawSample = samples[0];
function delta(sample) {
  return {
    integratedLufsDelta: round(sample.ebur128.integratedLufs - rawSample.ebur128.integratedLufs),
    truePeakDbDelta: round(sample.ebur128.truePeakDb - rawSample.ebur128.truePeakDb),
    noiseFloorDbDelta: round(
      (sample.astats.noiseFloorDb ?? NaN) - (rawSample.astats.noiseFloorDb ?? NaN),
    ),
    rmsLevelDbDelta: round((sample.astats.rmsLevelDb ?? NaN) - (rawSample.astats.rmsLevelDb ?? NaN)),
  };
}

const evidence = {
  generatedAt: new Date().toISOString(),
  ffmpeg: { path: FFMPEG, version },
  outDir: OUT_DIR,
  fixture:
    "deterministic 8s mono 48k WAV: 50Hz@-16dB hum + 220Hz@-18dB tremolo + 440Hz@-36dB + 3kHz@-42dB + white noise amp 0.05 seed=42, +(-8dB)",
  presets: PRESET_FILTERS,
  loudnorm: LOUDNORM,
  samples: samples.map((sample) => ({ ...sample, deltaFromRaw: delta(sample) })),
  listen: {
    note: "Files are regenerable review samples; automated metrics do not replace human listening.",
    order: [
      { file: raw, listenFor: "原始底噪（嘶声）与 3 kHz 处能量" },
      { file: voiceOnly, listenFor: "纯降噪/EQ：底噪下降、人声约 3 kHz 更清晰（电平未标准化）" },
      { file: path.join(OUT_DIR, "voice-final.mp3"), listenFor: "voice + loudnorm：-14 LUFS 成片预设听感" },
      { file: path.join(OUT_DIR, "voice-strong-final.mp3"), listenFor: "voice-strong：更强降噪与高频（齿音/气息需留意）" },
      { file: path.join(OUT_DIR, "denoise-final.mp3"), listenFor: "denoise：仅 afftdn 降噪 + loudnorm" },
    ],
    humanReview: "pending (manual listening checklist recorded above)",
  },
};

const evidenceFile = path.join(OUT_DIR, "evidence.json");
fs.writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
