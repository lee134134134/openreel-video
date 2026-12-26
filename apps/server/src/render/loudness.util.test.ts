import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildAssembleArgs, buildTranscodeArgs } from "./args";
import { run } from "./ffmpeg.utils";
import {
  buildLoudnormFilter,
  DEFAULT_LOUDNESS_TARGET,
  measureLoudness,
  normalizeLoudnessTarget,
  parseEbur128,
} from "./loudness.util";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffmpegReady = spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

describe("loudness target normalization", () => {
  it("accepts presets, booleans and valid objects", () => {
    expect(normalizeLoudnessTarget(undefined)).toBeUndefined();
    expect(normalizeLoudnessTarget(false)).toBeUndefined();
    expect(normalizeLoudnessTarget("unknown")).toBeUndefined();
    expect(normalizeLoudnessTarget(true)).toEqual(DEFAULT_LOUDNESS_TARGET);
    expect(normalizeLoudnessTarget("short-video")).toEqual({ targetLufs: -14, truePeakDb: -1, lra: 11 });
    expect(normalizeLoudnessTarget("podcast")).toEqual({ targetLufs: -16, truePeakDb: -1, lra: 11 });
    expect(normalizeLoudnessTarget({ targetLufs: -16, truePeakDb: -2, lra: 9 })).toEqual({
      targetLufs: -16,
      truePeakDb: -2,
      lra: 9,
    });
  });

  it("rejects out-of-range objects instead of silently clamping", () => {
    expect(normalizeLoudnessTarget({ targetLufs: 0, truePeakDb: -1 })).toBeUndefined();
    expect(normalizeLoudnessTarget({ targetLufs: -14, truePeakDb: 5 })).toBeUndefined();
    expect(normalizeLoudnessTarget({ targetLufs: -14, truePeakDb: -1, lra: 0 })).toBeUndefined();
  });

  it("builds the single-pass loudnorm filter", () => {
    expect(buildLoudnormFilter({ targetLufs: -14, truePeakDb: -1, lra: 11 })).toBe("loudnorm=I=-14:TP=-1:LRA=11");
  });
});

describe("parseEbur128", () => {
  it("reads the final summary block, ignoring periodic progress lines", () => {
    const stderr = [
      "size=N/A time=00:00:01.00 bitrate=N/A speed=1x",
      "Integrated loudness:",
      "  I:         -20.0 LUFS",
      "Loudness range:",
      "  LRA:         1.0 LU",
      "True peak:",
      "  Peak:      -10.0 dBFS",
      "Integrated loudness:",
      "  I:         -30.2 LUFS",
      "Loudness range:",
      "  LRA:         2.5 LU",
      "True peak:",
      "  Peak:      -12.4 dBFS",
    ].join("\n");
    const parsed = parseEbur128(stderr, DEFAULT_LOUDNESS_TARGET);
    expect(parsed).toEqual({
      integratedLufs: -30.2,
      truePeakDb: -12.4,
      lra: 2.5,
      suggestedGainDb: 16.2,
    });
  });

  it("returns undefined without a summary", () => {
    expect(parseEbur128("no audio", DEFAULT_LOUDNESS_TARGET)).toBeUndefined();
  });
});

describe("FFmpeg argument integration", () => {
  it("adds loudnorm once at the end of the assembled audio chain", () => {
    const args = buildAssembleArgs({
      output: "joined.mp4", width: 640, height: 360, fps: 24,
      segments: [
        { path: "a.png", durationSec: 2, audioPath: "voice.wav" },
        { path: "b.png", durationSec: 2 },
      ],
      audioTracks: [{ fileRef: "music.mp3", volume: 0.2, role: "bgm" }],
      subtitleMode: "none",
      loudness: { targetLufs: -14, truePeakDb: -1, lra: 11 },
    });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph.match(/loudnorm=/g)).toHaveLength(1);
    expect(graph).toContain("[amixout]loudnorm=I=-14:TP=-1:LRA=11,aresample=48000[aout]");
  });

  it("skips loudnorm when the target is absent", () => {
    const args = buildAssembleArgs({
      output: "joined.mp4", width: 640, height: 360, fps: 24,
      segments: [{ path: "a.png", durationSec: 2, audioPath: "voice.wav" }],
      subtitleMode: "none",
    });
    expect(args.join(" ")).not.toContain("loudnorm");
  });

  it("adds loudnorm to transcodes when requested", () => {
    const args = buildTranscodeArgs({
      input: "in.mp4",
      output: "out.mp4",
      loudness: { targetLufs: -14, truePeakDb: -1, lra: 11 },
    });
    expect(args[args.indexOf("-af") + 1]).toBe("loudnorm=I=-14:TP=-1:LRA=11,aresample=48000");
  });
});

describe("FFmpeg loudness fixtures", () => {
  it.skipIf(!ffmpegReady)("measures quiet and loud fixtures and normalizes an assembled mix", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-loudness-"));
    temporary.push(dir);
    const quiet = path.join(dir, "quiet.wav");
    const loud = path.join(dir, "loud.wav");
    const still = path.join(dir, "still.png");

    const madeQuiet = await run([
      "-y", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=3",
      "-af", "volume=-30dB", "-ac", "2", quiet,
    ], { command: ffmpeg, timeoutSec: 30 });
    expect(madeQuiet.code, madeQuiet.stderr.slice(-300)).toBe(0);
    const madeLoud = await run([
      "-y", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=3",
      "-ac", "2", loud,
    ], { command: ffmpeg, timeoutSec: 30 });
    expect(madeLoud.code, madeLoud.stderr.slice(-300)).toBe(0);
    const madeStill = await run([
      "-y", "-f", "lavfi", "-i", "color=c=0x334455:s=320x240", "-frames:v", "1", still,
    ], { command: ffmpeg, timeoutSec: 30 });
    expect(madeStill.code).toBe(0);

    const quietMeasured = await measureLoudness(quiet, { ffmpegPath: ffmpeg });
    const loudMeasured = await measureLoudness(loud, { ffmpegPath: ffmpeg });
    expect(quietMeasured).not.toBeNull();
    expect(loudMeasured).not.toBeNull();
    // The -30 dB fixture must measure well below the full-scale fixture.
    expect(quietMeasured!.integratedLufs).toBeLessThan(loudMeasured!.integratedLufs - 20);
    expect(quietMeasured!.suggestedGainDb).toBeGreaterThan(0);
    expect(quietMeasured!.suggestedGainDb).toBeLessThanOrEqual(20);

    const output = path.join(dir, "normalized.mp4");
    const args = buildAssembleArgs({
      output, width: 320, height: 240, fps: 24,
      segments: [{ path: still, durationSec: 3, audioPath: quiet }],
      subtitleMode: "none",
      loudness: { targetLufs: -14, truePeakDb: -1, lra: 11 },
    });
    const rendered = await run(["-nostats", ...args], { command: ffmpeg, timeoutSec: 60 });
    expect(rendered.code, rendered.stderr.slice(-600)).toBe(0);
    const normalized = await measureLoudness(output, { ffmpegPath: ffmpeg });
    expect(normalized).not.toBeNull();
    expect(Math.abs(normalized!.integratedLufs - -14)).toBeLessThanOrEqual(2);
    expect(normalized!.truePeakDb).toBeLessThanOrEqual(-0.5);
  }, 90_000);
});
