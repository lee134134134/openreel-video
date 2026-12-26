import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildAudioEnhanceFilter,
  measureAudioSignal,
  normalizeAudioEnhance,
  parseAstats,
  writeSpectrumImage,
} from "./audio-enhance.util";
import { run } from "./ffmpeg.utils";
import { measureLoudness } from "./loudness.util";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffmpegReady = spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "[envsitter: DATABASE_URL redacted]-audio-enhance-"));
  temporary.push(dir);
  return dir;
}

describe("audio enhance normalization", () => {
  it("accepts presets, booleans and object overrides", () => {
    expect(normalizeAudioEnhance(undefined)).toBeUndefined();
    expect(normalizeAudioEnhance(false)).toBeUndefined();
    expect(normalizeAudioEnhance("off")).toBeUndefined();
    expect(normalizeAudioEnhance("none")).toBeUndefined();
    expect(normalizeAudioEnhance("")).toBeUndefined();
    expect(normalizeAudioEnhance("unknown")).toBeUndefined();

    expect(normalizeAudioEnhance(true)).toMatchObject({
      preset: "voice",
      filter:
        "highpass=f=80,afftdn=nr=12:nf=-35:tn=1,equalizer=f=220:t=q:w=1:g=-1.5,equalizer=f=3000:t=q:w=1.2:g=2.5",
      noiseReduction: 12,
      noiseFloorDb: -35,
      highpassHz: 80,
      eqBands: 2,
    });
    expect(normalizeAudioEnhance("voice-strong")?.filter).toBe(
      "highpass=f=90,afftdn=nr=18:nf=-32:tn=1,equalizer=f=220:t=q:w=1:g=-2,equalizer=f=3000:t=q:w=1.2:g=3.5,equalizer=f=6500:t=q:w=1.5:g=1.5",
    );
    expect(normalizeAudioEnhance("denoise")?.filter).toBe("afftdn=nr=12:nf=-35:tn=1");
    expect(normalizeAudioEnhance(" VOICE ")?.preset).toBe("voice");

    expect(
      normalizeAudioEnhance({
        preset: "voice",
        highpassHz: false,
        equalizer: [{ frequency: 120, gainDb: -3 }],
      }),
    ).toMatchObject({
      filter: "afftdn=nr=12:nf=-35:tn=1,equalizer=f=120:t=q:w=1:g=-3",
      eqBands: 1,
    });
    expect(normalizeAudioEnhance({ preset: "voice", noiseReduction: false })?.filter).toBe(
      "highpass=f=80,equalizer=f=220:t=q:w=1:g=-1.5,equalizer=f=3000:t=q:w=1.2:g=2.5",
    );
    expect(
      normalizeAudioEnhance({
        preset: "denoise",
        noiseReduction: 20,
        noiseFloorDb: -40,
        highpassHz: 100,
        equalizer: [{ frequency: 1000, gainDb: 2, q: 2 }],
      })?.filter,
    ).toBe("highpass=f=100,afftdn=nr=20:nf=-40:tn=1,equalizer=f=1000:t=q:w=2:g=2");
    expect(normalizeAudioEnhance({ preset: "denoise", noiseReduction: false })).toBeUndefined();
  });

  it("rejects out-of-range settings instead of silently clamping", () => {
    expect(normalizeAudioEnhance({ noiseReduction: 0 })).toBeUndefined();
    expect(normalizeAudioEnhance({ noiseReduction: 98 })).toBeUndefined();
    expect(normalizeAudioEnhance({ noiseFloorDb: -10 })).toBeUndefined();
    expect(normalizeAudioEnhance({ noiseFloorDb: -90 })).toBeUndefined();
    expect(normalizeAudioEnhance({ highpassHz: 500 })).toBeUndefined();
    expect(normalizeAudioEnhance({ highpassHz: 10 })).toBeUndefined();
    expect(normalizeAudioEnhance({ preset: "nope" })).toBeUndefined();
    expect(
      normalizeAudioEnhance({
        equalizer: Array.from({ length: 9 }, (_, index) => ({ frequency: 100 + index * 100, gainDb: 1 })),
      }),
    ).toBeUndefined();
    expect(
      normalizeAudioEnhance({ equalizer: [{ frequency: 10, gainDb: 1 }] }),
    ).toBeUndefined();
    expect(
      normalizeAudioEnhance({ equalizer: [{ frequency: 1000, gainDb: 30 }] }),
    ).toBeUndefined();
    expect(
      normalizeAudioEnhance({ equalizer: [{ frequency: 1000, gainDb: 1, q: 0 }] }),
    ).toBeUndefined();
    expect(normalizeAudioEnhance(42 as never)).toBeUndefined();
  });

  it("builds the filter for raw and already-normalized settings", () => {
    expect(buildAudioEnhanceFilter(undefined)).toBeUndefined();
    expect(buildAudioEnhanceFilter(false)).toBeUndefined();
    expect(buildAudioEnhanceFilter("denoise")).toBe("afftdn=nr=12:nf=-35:tn=1");
    const normalized = normalizeAudioEnhance("voice")!;
    expect(buildAudioEnhanceFilter(normalized)).toBe(normalized.filter);
  });
});

describe("parseAstats", () => {
  it("reads the final Overall block and ignores per-channel values", () => {
    const stderr = [
      "[Parsed_astats_0 @ 0x1] Channel: 1",
      "[Parsed_astats_0 @ 0x1] Peak level dB: -10.000000",
      "[Parsed_astats_0 @ 0x1] Overall",
      "[Parsed_astats_0 @ 0x1] DC offset: 0.000002",
      "[Parsed_astats_0 @ 0x1] Peak level dB: -38.053056",
      "[Parsed_astats_0 @ 0x1] RMS level dB: -41.073859",
      "[Parsed_astats_0 @ 0x1] RMS peak dB: -41.042495",
      "[Parsed_astats_0 @ 0x1] Flat factor: 12.364133",
      "[Parsed_astats_0 @ 0x1] Noise floor dB: -41.073859",
    ].join("\n");
    expect(parseAstats(stderr)).toEqual({
      dcOffset: 0.000002,
      peakLevelDb: -38.053056,
      rmsLevelDb: -41.073859,
      rmsPeakDb: -41.042495,
      flatFactor: 12.364133,
      noiseFloorDb: -41.073859,
    });
  });

  it("returns null without an Overall block and skips -inf values", () => {
    expect(parseAstats("no audio stats")).toBeNull();
    const stderr = [
      "[Parsed_astats_0 @ 0x1] Overall",
      "[Parsed_astats_0 @ 0x1] Peak level dB: -inf",
      "[Parsed_astats_0 @ 0x1] RMS level dB: -20.0",
    ].join("\n");
    expect(parseAstats(stderr)).toEqual({ rmsLevelDb: -20 });
  });
});

describe("FFmpeg audio enhance fixtures", () => {
  it.skipIf(!ffmpegReady)("measures signal stats, renders a spectrogram and normalizes a processed sample", async () => {
    const dir = tempDir();
    const noisy = path.join(dir, "noisy.wav");
    const made = await run([
      "-y",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
      "-f", "lavfi", "-i", "anoisesrc=color=white:amplitude=0.05:sample_rate=48000:duration=2:seed=42",
      "-filter_complex", "[0:a]volume=-24dB[t];[t][1:a]amix=inputs=2:duration=first:normalize=0[a]",
      "-map", "[a]", "-c:a", "pcm_s16le", noisy,
    ], { command: ffmpeg, timeoutSec: 30 });
    expect(made.code, made.stderr.slice(-300)).toBe(0);

    const raw = await measureAudioSignal(noisy, { ffmpegPath: ffmpeg });
    expect(raw).toBeTruthy();
    expect(typeof raw?.noiseFloorDb).toBe("number");
    expect(typeof raw?.rmsLevelDb).toBe("number");
    expect(typeof raw?.peakLevelDb).toBe("number");

    const enhance = normalizeAudioEnhance("voice")!;
    const enhanced = await measureAudioSignal(noisy, { ffmpegPath: ffmpeg, af: enhance.filter });
    expect(enhanced?.af).toBe(enhance.filter);
    expect(typeof enhanced?.noiseFloorDb).toBe("number");
    expect(enhanced?.noiseFloorDb).not.toBeCloseTo(raw!.noiseFloorDb!, 0);

    const spectrum = path.join(dir, "spectrum.png");
    expect(await writeSpectrumImage(noisy, spectrum, { ffmpegPath: ffmpeg })).toBe(true);
    expect(fs.statSync(spectrum).size).toBeGreaterThan(1000);

    const processed = path.join(dir, "processed.mp3");
    const encoded = await run([
      "-y", "-i", noisy, "-vn",
      "-af", `${enhance.filter},loudnorm=I=-14:TP=-1:LRA=11,aresample=48000`,
      "-c:a", "libmp3lame", "-b:a", "128k", processed,
    ], { command: ffmpeg, timeoutSec: 30 });
    expect(encoded.code, encoded.stderr.slice(-300)).toBe(0);

    const rawLoudness = (await measureLoudness(noisy, { ffmpegPath: ffmpeg }))!;
    const processedLoudness = (await measureLoudness(processed, { ffmpegPath: ffmpeg }))!;
    expect(processedLoudness.integratedLufs).toBeGreaterThan(rawLoudness.integratedLufs);
    expect(Math.abs(processedLoudness.integratedLufs - -14)).toBeLessThan(2);
    expect(processedLoudness.truePeakDb).toBeLessThanOrEqual(-0.5);
  }, 60_000);
});
