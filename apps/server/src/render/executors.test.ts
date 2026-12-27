import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { executeRenderJob } from "./executors";
import { hasAudioStreamUse, probeVideoDuration, run } from "./ffmpeg.utils";
import { chunkPaths, readChunkManifest } from "./chunk-signature";
import { measureLoudness } from "./loudness.util";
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
  it.skipIf(!ffmpegReady)("renders a PIP overlay on a videogen-compose output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-videogen-pip-"));
    temporary.push(dir);
    const main = path.join(dir, "main.png");
    const pip = path.join(dir, "presenter.png");
    const mainMade = await run([
      "-y", "-f", "lavfi", "-i", "color=c=0x203040:s=320x240",
      "-frames:v", "1", "-update", "1", main,
    ]);
    const pipMade = await run([
      "-y", "-f", "lavfi", "-i", "color=c=0x00ff00:s=160x160",
      "-frames:v", "1", "-update", "1", pip,
    ]);
    expect(mainMade.code).toBe(0);
    expect(pipMade.code).toBe(0);

    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "videogen-compose", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const result = await executeRenderJob(row, {
      clips: [
        { path: main, durationSec: 1, shotRole: "aroll" },
        { path: main, durationSec: 1, shotRole: "broll" },
        { path: main, durationSec: 1, shotRole: "pip" },
      ],
      width: 320,
      height: 240,
      fps: 12,
      pipOverlay: pip,
      pipPosition: "right-bottom",
    }, { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" });

    expect(fs.existsSync(result.outputPath)).toBe(true);
    expect(await probeVideoDuration(result.outputPath)).toBeCloseTo(3, 1);
    const samplePixel = async (timeSec: number, filename: string): Promise<Buffer> => {
      const pixelPath = path.join(dir, filename);
      const pixel = await run([
        "-y", "-v", "error", "-ss", String(timeSec), "-i", result.outputPath,
        "-vf", "crop=2:2:236:156",
        "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", pixelPath,
      ]);
      expect(pixel.code, pixel.stderr).toBe(0);
      return fs.readFileSync(pixelPath);
    };
    const arollPixel = await samplePixel(0.5, "aroll-pixel.rgb");
    const brollPixel = await samplePixel(1.5, "broll-pixel.rgb");
    const pipPixel = await samplePixel(2.5, "pip-pixel.rgb");
    expect(arollPixel[1]).toBeLessThan(100); // no overlay on A-roll
    expect(brollPixel[1]).toBeLessThan(100); // no overlay on B-roll
    expect(pipPixel[1]).toBeGreaterThan(180); // green presenter visible during PIP shot
    expect(pipPixel[1]).toBeGreaterThan(pipPixel[0] * 2);
    expect(pipPixel[1]).toBeGreaterThan(pipPixel[2] * 2);
  }, 30000);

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

describe("audio enhance rendering", () => {
  it.skipIf(!ffmpegReady)("transcodes with audioEnhance + loudness and produces normalized audio", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "[envsitter: DATABASE_URL redacted]-render-audio-"));
    temporary.push(dir);
    const input = path.join(dir, "input.mp4");
    const generated = await run([
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
      "-filter:a", "volume=-30dB",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac", "-shortest", input,
    ], { timeoutSec: 30 });
    expect(generated.code, generated.stderr.slice(-300)).toBe(0);
    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "transcode", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const result = await executeRenderJob(
      row,
      { input, audioEnhance: "voice", loudness: "short-video" },
      { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" },
    );
    expect(await hasAudioStreamUse("ffprobe", result.outputPath)).toBe(true);
    const loudness = (await measureLoudness(result.outputPath, { ffmpegPath: "ffmpeg" }))!;
    expect(Math.abs(loudness.integratedLufs - -14)).toBeLessThan(3);
    expect(loudness.truePeakDb).toBeLessThanOrEqual(-0.5);
  }, 30_000);

  it.skipIf(!ffmpegReady)("applies audioEnhance once after chunk concat and varies the chunk signature", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "[envsitter: DATABASE_URL redacted]-render-enhance-"));
    temporary.push(dir);
    const stillA = path.join(dir, "a.png");
    const stillB = path.join(dir, "b.png");
    const voice = path.join(dir, "voice.wav");
    const made = await Promise.all([
      run(["-y", "-f", "lavfi", "-i", "color=c=0x334455:s=320x240", "-frames:v", "1", stillA], { timeoutSec: 20 }),
      run(["-y", "-f", "lavfi", "-i", "color=c=0x556677:s=320x240", "-frames:v", "1", stillB], { timeoutSec: 20 }),
      run([
        "-y", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=1",
        "-filter:a", "volume=-30dB", "-c:a", "pcm_s16le", voice,
      ], { timeoutSec: 20 }),
    ]);
    expect(made.every((item) => item.code === 0)).toBe(true);

    const row: RenderJobRow = {
      id: crypto.randomUUID(), kind: "assembly", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const payload = {
      segments: [
        { path: stillA, durationSec: 1, audioPath: voice },
        { path: stillB, durationSec: 1, audioPath: voice },
      ],
      width: 320, height: 240, fps: 12,
      loudness: "short-video",
      audioEnhance: "voice",
    };
    const options = { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", chunkSeconds: 1 };
    const first = await executeRenderJob(row, payload, options);
    expect(first.chunks).toEqual({ total: 2, reused: 0 });
    expect(await probeVideoDuration(first.outputPath)).toBeCloseTo(2, 1);
    expect(await hasAudioStreamUse("ffprobe", first.outputPath)).toBe(true);

    const reused = await executeRenderJob(row, payload, options);
    expect(reused.chunks).toEqual({ total: 2, reused: 2 });

    // Changing only the enhancement preset invalidates every chunk.
    const changed = await executeRenderJob(row, { ...payload, audioEnhance: "denoise" }, options);
    expect(changed.chunks).toEqual({ total: 2, reused: 0 });
    const manifest = readChunkManifest(chunkPaths(dir, row.id).dir);
    expect(manifest?.signature).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);
});

describe("assembly chunk resume", () => {
  async function still(dir: string, name: string, color: string): Promise<string> {
    const file = path.join(dir, name);
    const made = await run([
      "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x240`, "-frames:v", "1", "-update", "1", file,
    ]);
    expect(made.code, made.stderr.slice(-300)).toBe(0);
    return file;
  }

  function assemblyRow(): RenderJobRow {
    return {
      id: crypto.randomUUID(), kind: "assembly", state: "queued", progress: 0,
      outputFormat: "mp4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
  }

  it.skipIf(!ffmpegReady)("resumes after interruption reusing completed chunks and cleaning stale parts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-resume-"));
    temporary.push(dir);
    const segments = [
      { path: await still(dir, "a.png", "0x334455"), durationSec: 1 },
      { path: await still(dir, "b.png", "0x556677"), durationSec: 1 },
      { path: await still(dir, "c.png", "0x778899"), durationSec: 1 },
    ];
    const row = assemblyRow();
    const payload = { segments, width: 320, height: 240, fps: 12 };
    const options = { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", chunkSeconds: 1 };
    const controller = new AbortController();
    let aborted = false;
    await expect(executeRenderJob(row, payload, {
      ...options,
      signal: controller.signal,
      onStage: (stage) => {
        if (!aborted && stage.includes("1/3")) {
          aborted = true;
          controller.abort();
        }
      },
    })).rejects.toThrow(/渲染已取消/);

    const paths = chunkPaths(dir, row.id);
    const partial = readChunkManifest(paths.dir);
    expect(partial?.chunks).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, `${row.id}.mp4`))).toBe(false);

    // Simulate a crashed chunk and a stale extra chunk file.
    const badPart = path.join(paths.dir, "chunk-001.mp4.part.mp4");
    const stale = path.join(paths.dir, "chunk-099.mp4");
    fs.writeFileSync(badPart, "bad");
    fs.writeFileSync(stale, "stale");

    const resumed = await executeRenderJob(row, payload, options);
    expect(resumed.chunks).toEqual({ total: 3, reused: 1 });
    expect(fs.existsSync(badPart)).toBe(false);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(resumed.outputPath)).toBe(true);
    expect(await probeVideoDuration(resumed.outputPath)).toBeCloseTo(3, 1);
    const manifest = readChunkManifest(paths.dir);
    expect(manifest?.chunks).toHaveLength(3);
    expect(manifest?.totalChunks).toBe(3);
  }, 60_000);

  it.skipIf(!ffmpegReady)("reruns all chunks when an input changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-render-resume-"));
    temporary.push(dir);
    const segments = [
      { path: await still(dir, "a.png", "0x334455"), durationSec: 1 },
      { path: await still(dir, "b.png", "0x556677"), durationSec: 1 },
    ];
    const row = assemblyRow();
    const payload = { segments, width: 320, height: 240, fps: 12 };
    const options = { jobsDir: dir, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", chunkSeconds: 1 };
    const first = await executeRenderJob(row, payload, options);
    expect(first.chunks).toEqual({ total: 2, reused: 0 });

    // Complete rerun with identical inputs reuses both chunks.
    const again = await executeRenderJob(row, payload, options);
    expect(again.chunks).toEqual({ total: 2, reused: 2 });

    // Changing an input invalidates the signature and reruns everything.
    await still(dir, "a.png", "0xaa3355");
    const changed = await executeRenderJob(row, payload, options);
    expect(changed.chunks).toEqual({ total: 2, reused: 0 });
    expect(await probeVideoDuration(changed.outputPath)).toBeCloseTo(2, 1);
  }, 60_000);
});
