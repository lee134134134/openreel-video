import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { executeRenderJob } from "./executors";
import { probeVideoDuration, run } from "./ffmpeg.utils";
import type { RenderJobRow } from "./render.service";

const ffmpegReady = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

describe("transcode executor", () => {
  it.skipIf(!ffmpegReady)("renders a real one-second MP4", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-test-"));
    temporary.push(dir);
    const input = path.join(dir, "input.mp4");
    const generated = await run(["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=1", "-pix_fmt", "yuv420p", input]);
    expect(generated.code).toBe(0);
    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "transcode", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const result = await executeRenderJob(row, { input, transcodeOptions: { crfLevel: 28 } }, {
      jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe",
    });
    expect(fs.existsSync(result.outputPath)).toBe(true);
    expect(result.outputUrl).toBe(`/api/files/jobs/${row.id}.mp4`);
    expect(await probeVideoDuration(result.outputPath)).toBeCloseTo(1, 1);
  }, 20000);

  it.skipIf(!ffmpegReady)("publishes the final MP4 atomically and clears a stale part file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-test-"));
    temporary.push(dir);
    const input = path.join(dir, "input.mp4");
    const generated = await run(["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=1", "-pix_fmt", "yuv420p", input]);
    expect(generated.code).toBe(0);
    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "transcode", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    // Simulate a crash that left a half-written encode behind.
    const part = path.join(dir, `${row.id}.part.mp4`);
    fs.writeFileSync(part, "truncated");

    const result = await executeRenderJob(row, { input, transcodeOptions: { crfLevel: 28 } }, {
      jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe",
    });

    expect(fs.existsSync(result.outputPath)).toBe(true);
    expect(fs.existsSync(part)).toBe(false);
    expect(await probeVideoDuration(result.outputPath)).toBeCloseTo(1, 1);
  }, 20000);
});

describe("assembly executor clip validation", () => {
  it.skipIf(!ffmpegReady)("rejects a streamless clip with a readable error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-test-"));
    temporary.push(dir);
    const broken = path.join(dir, "broken.mp4");
    const made = await run(["-y", "-f", "lavfi", "-i", "color=c=black:s=320x240", "-frames:v", "0", broken]);
    expect(made.code).toBe(0);
    expect(fs.statSync(broken).size).toBeLessThan(1024);
    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "assembly", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await expect(executeRenderJob(row, {
      segments: [{ path: broken, durationSec: 1 }],
      width: 320, height: 240, fps: 24,
    }, { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" })).rejects.toThrow(/没有可解码画面/);
  }, 20000);

  it.skipIf(!ffmpegReady)("falls back to the poster still when a clip has no video stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-test-"));
    temporary.push(dir);
    const broken = path.join(dir, "broken.mp4");
    await run(["-y", "-f", "lavfi", "-i", "color=c=black:s=320x240", "-frames:v", "0", broken]);
    const still = path.join(dir, "still.png");
    const stillMade = await run(["-y", "-f", "lavfi", "-i", "color=c=0x334455:s=320x240", "-frames:v", "1", still]);
    expect(stillMade.code).toBe(0);
    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "assembly", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const result = await executeRenderJob(row, {
      segments: [{ path: broken, still, durationSec: 1 }],
      width: 320, height: 240, fps: 24,
    }, { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" });
    expect(fs.existsSync(result.outputPath)).toBe(true);
    expect(await probeVideoDuration(result.outputPath)).toBeCloseTo(1, 1);
  }, 30000);
});
