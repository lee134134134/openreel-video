import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "./ffmpeg.utils";
import {
  checkPlanStructure,
  defaultSheetTimes,
  detectDuplicateRuns,
  detectWhiteFlashes,
  lookVideoFile,
  parseBlackIntervals,
  parseFrameHashes,
  parseFreezeIntervals,
  parseLumaSamples,
} from "./look.service";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffmpegReady = spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-look-"));
  temporary.push(dir);
  return dir;
}

describe("look pure parsers", () => {
  it("parses luma samples and detects short white flashes", () => {
    const output = [
      "frame:0 pts:0 pts_time:0", "lavfi.signalstats.YAVG=80.000",
      "frame:1 pts:1 pts_time:0.25", "lavfi.signalstats.YAVG=82.000",
      "frame:2 pts:2 pts_time:0.5", "lavfi.signalstats.YAVG=240.000",
      "frame:3 pts:3 pts_time:0.75", "lavfi.signalstats.YAVG=238.000",
      "frame:4 pts:4 pts_time:1.0", "lavfi.signalstats.YAVG=81.000",
      "frame:5 pts:5 pts_time:1.25", "lavfi.signalstats.YAVG=83.000",
    ].join("\n");
    const samples = parseLumaSamples(output, 4);
    expect(samples).toHaveLength(6);
    const flashes = detectWhiteFlashes(samples);
    expect(flashes).toHaveLength(1);
    expect(flashes[0].startSec).toBeCloseTo(0.375, 2);
    expect(flashes[0].endSec).toBeCloseTo(1.125, 2);
    // A long white scene is not a flash.
    const whiteScene = Array.from({ length: 12 }, (_, index) => ({ timeSec: index / 4, meanLuma: 240 }));
    expect(detectWhiteFlashes(whiteScene)).toHaveLength(0);
  });

  it("parses framehash output and detects duplicate runs", () => {
    const output = [
      "#format: frame checksums",
      "#version: 2",
      "0, 0, 0, 1, 576, aaaa",
      "0, 1, 1, 1, 576, bbbb",
      "0, 2, 2, 1, 576, cccc",
      "0, 3, 3, 1, 576, cccc",
      "0, 4, 4, 1, 576, cccc",
      "0, 5, 5, 1, 576, dddd",
    ].join("\n");
    const hashes = parseFrameHashes(output);
    expect(hashes).toEqual(["aaaa", "bbbb", "cccc", "cccc", "cccc", "dddd"]);
    const runs = detectDuplicateRuns(hashes, 2);
    expect(runs).toEqual([{ startSec: 1, endSec: 2.5 }]);
  });

  it("parses freeze/black intervals including EOF-open spans", () => {
    const freezeStderr = [
      "freeze_start: 1.0", "freeze_duration: 2.0", "freeze_end: 3.0",
      "freeze_start: 7.0", "freeze_duration: 3.0",
    ].join("\n");
    expect(parseFreezeIntervals(freezeStderr, 10)).toEqual([
      { startSec: 1, endSec: 3 },
      { startSec: 7, endSec: 10 },
    ]);
    const blackStderr = "black_start:0.5 black_end:2.0 black_duration:1.5 black_start:8.0";
    expect(parseBlackIntervals(blackStderr, 10)).toEqual([
      { startSec: 0.5, endSec: 2 },
      { startSec: 8, endSec: 10 },
    ]);
  });

  it("computes midpoint contact-sheet times and validates plan structure", () => {
    expect(defaultSheetTimes(10, 4)).toEqual([1.25, 3.75, 6.25, 8.75]);
    expect(defaultSheetTimes(10, 2, [2, 6])).toEqual([3, 5]);
    const plan = {
      scenes: [
        { index: 0, narration: "hello", durationSec: 2 },
        { index: 1, narration: " ", durationSec: 0 },
        { index: 0, narration: "dup", durationSec: 1 },
      ],
    } as never;
    const issues = checkPlanStructure(plan as never);
    expect(issues.every((issue) => issue.code === "plan-structure")).toBe(true);
    expect(issues.some((issue) => issue.message.includes("时长无效"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("缺少旁白"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("序号重复"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("不连续"))).toBe(true);
  });

  it("flags narration drift and too-short scene gaps", () => {
    const issues = checkPlanStructure({
      scenes: [
        { index: 0, narration: "这是一个很长很长很长很长很长很长的旁白", durationSec: 1.8 },
        { index: 1, narration: "短", durationSec: 4 },
        { index: 2, narration: "ok", durationSec: 0.1 },
      ],
    } as never);
    expect(issues.some((issue) => issue.message.includes("口播赶读"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("长静默/漂移"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("时长过短"))).toBe(true);
  });
});

describe("lookVideoFile (FFmpeg fixtures)", () => {
  const make = async (args: string[]): Promise<void> => {
    const result = await run(["-y", ...args], { command: ffmpeg, timeoutSec: 60 });
    expect(result.code, result.stderr.slice(-400)).toBe(0);
  };

  it.skipIf(!ffmpegReady)("returns a clean result for a moving, normalized clip", async () => {
    const dir = tempDir();
    const video = path.join(dir, "clean.mp4");
    await make([
      "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
      "-af", "loudnorm=I=-14:TP=-1:LRA=11", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest", video,
    ]);
    const result = await lookVideoFile(video, {
      ffmpegPath: ffmpeg,
      ffprobePath: "ffprobe",
      outputDir: path.join(dir, "look"),
      count: 12,
      audioEnhance: "voice",
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.frameTimes).toHaveLength(12);
    expect(result.sheetPath).toBeTruthy();
    expect(fs.existsSync(result.sheetPath!)).toBe(true);
    expect(result.frameTimes[0]).toBeGreaterThan(0);
    expect(result.frameTimes[11]).toBeLessThan(result.durationSec);
    const firstLuma = result.frames.find((frame) => frame.timeSec === result.frameTimes[0])?.meanLuma;
    expect(typeof firstLuma === "number" ? firstLuma : 0).toBeGreaterThan(0);
    expect(result.loudness?.withinTarget).toBe(true);
    expect(result.checks.find((check) => check.name === "audio_signal")?.passed).toBe(true);
    expect(typeof result.audio?.noiseFloorDb).toBe("number");
    expect(typeof result.audio?.rmsLevelDb).toBe("number");
    expect(result.audio?.spectrumPath && fs.existsSync(result.audio.spectrumPath)).toBe(true);
    expect(result.audio?.enhanced?.preset).toBe("voice");
    expect(result.audio?.enhanced?.filter).toContain("afftdn=");
    expect(typeof result.audio?.enhanced?.noiseFloorDb).toBe("number");
  }, 90_000);

  it.skipIf(!ffmpegReady)("flags white flash, long still, duplicate frames and black spans", async () => {
    const dir = tempDir();
    // 6s static color + 8s frozen scene to trigger long-still/duplicates,
    // 1.5s black and a 0.5s white flash.
    const flash = path.join(dir, "flash.mp4");
    await make([
      "-f", "lavfi", "-i", "color=c=0x334455:s=320x240:r=24:d=2",
      "-f", "lavfi", "-i", "color=white:s=320x240:r=24:d=0.5",
      "-f", "lavfi", "-i", "color=c=0x334455:s=320x240:r=24:d=2",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", flash,
    ]);
    const flashResult = await lookVideoFile(flash, {
      ffmpegPath: ffmpeg, ffprobePath: "ffprobe", outputDir: path.join(dir, "flash-look"), noSheet: true,
    });
    expect(flashResult.issues.map((issue) => issue.code)).toContain("white-flash");
    expect(flashResult.issues.map((issue) => issue.code)).toContain("duplicate-frames");

    const still = path.join(dir, "still.mp4");
    await make([
      "-f", "lavfi", "-i", "color=c=0x334455:s=320x240:r=24:d=8",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", still,
    ]);
    const stillResult = await lookVideoFile(still, {
      ffmpegPath: ffmpeg, ffprobePath: "ffprobe", outputDir: path.join(dir, "still-look"), noSheet: true,
    });
    expect(stillResult.issues.map((issue) => issue.code)).toContain("long-still");

    const black = path.join(dir, "black.mp4");
    await make([
      "-f", "lavfi", "-i", "color=c=black:s=320x240:r=24:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", black,
    ]);
    const blackResult = await lookVideoFile(black, {
      ffmpegPath: ffmpeg, ffprobePath: "ffprobe", outputDir: path.join(dir, "black-look"), noSheet: true,
    });
    expect(blackResult.issues.map((issue) => issue.code)).toContain("black-frames");
  }, 120_000);
});
