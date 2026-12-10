import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { extractLastUsableFrame, isBlackMedia, isNearBlack, measureLuma } from "./media-quality";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffmpegReady = spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-quality-"));
  temporary.push(dir);
  return dir;
}

function makeImage(dir: string, name: string, color: string): string {
  const file = path.join(dir, name);
  const result = spawnSync(ffmpeg, ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x90`, "-frames:v", "1", file], { stdio: "ignore" });
  if (result.status !== 0) throw new Error(`could not create ${name}`);
  return file;
}

afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

describe("media quality", () => {
  it.skipIf(!ffmpegReady)("rejects a black still and accepts a lit one", async () => {
    const dir = tempDir();
    const black = makeImage(dir, "black.png", "black");
    const lit = makeImage(dir, "lit.png", "0x334455");
    expect(await isBlackMedia(ffmpeg, black)).toBe(true);
    expect(await isBlackMedia(ffmpeg, lit)).toBe(false);
    expect(isNearBlack(await measureLuma(ffmpeg, lit))).toBe(false);
  });

  it.skipIf(!ffmpegReady)("skips the fade-to-black tail when extracting the boundary frame", async () => {
    const dir = tempDir();
    const clip = path.join(dir, "fade.mp4");
    const made = spawnSync(ffmpeg, [
      "-y", "-f", "lavfi", "-i", "color=c=0x6699cc:s=160x90:d=2:r=24",
      "-vf", "fade=t=out:st=1.0:d=1.0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", clip,
    ], { stdio: "ignore" });
    expect(made.status).toBe(0);
    const output = path.join(dir, "boundary.png");
    const frame = await extractLastUsableFrame({ ffmpeg, clipPath: clip, output });
    expect(frame).toBe(output);
    expect(await isBlackMedia(ffmpeg, output)).toBe(false);
  });

  it.skipIf(!ffmpegReady)("returns no boundary frame for an all-black clip instead of chaining black", async () => {
    const dir = tempDir();
    const clip = path.join(dir, "black.mp4");
    const made = spawnSync(ffmpeg, [
      "-y", "-f", "lavfi", "-i", "color=c=black:s=160x90:d=1:r=24",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", clip,
    ], { stdio: "ignore" });
    expect(made.status).toBe(0);
    expect(await extractLastUsableFrame({ ffmpeg, clipPath: clip, output: path.join(dir, "boundary.png") })).toBeUndefined();
  });
});
