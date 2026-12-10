import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "../render/ffmpeg.utils";

/**
 * Frame-level quality checks shared by the still, video and chaining stages.
 *
 * The cinematic pipeline used to accept any non-empty file as a keyframe, so a
 * black still (wrong checkpoint, empty CLIP, failed decode) was animated into a
 * black shot and then chained into every following shot. These helpers measure
 * actual luma and reject near-black frames before they enter the chain.
 */

export interface FrameLuma {
  /** Mean luma (0-255), the brightest sampled frame for multi-frame media. */
  avg: number;
  /** Peak luma (0-255); a dark scene with any highlight keeps a high max. */
  max: number;
}

function numbers(text: string, key: string): number[] {
  return [...text.matchAll(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`, "g"))].map((match) => Number(match[1]));
}

/**
 * Measure luma with ffmpeg's signalstats on a tiny grayscale copy. Works for
 * both single images and videos (the brightest sampled frame wins, so a video
 * is only "black" when every frame is black).
 */
export async function measureLuma(ffmpeg: string, file: string): Promise<FrameLuma | undefined> {
  if (!file || !fs.existsSync(file) || fs.statSync(file).size === 0) return undefined;
  const result = await run(
    [
      "-v", "error",
      "-i", file,
      "-vf", "scale=64:64,format=gray,signalstats,metadata=print:file=-",
      "-f", "null", "-",
    ],
    { command: ffmpeg, timeoutSec: 30 },
  );
  const out = `${result.stdout}\n${result.stderr}`;
  const avg = numbers(out, "YAVG");
  if (!avg.length) return undefined;
  const max = numbers(out, "YMAX");
  return {
    avg: Math.max(...avg),
    max: max.length ? Math.max(...max) : 0,
  };
}

/**
 * A frame is unusable when it is essentially black. Pure black (avg < 2) is
 * always rejected; a very dark frame is only rejected when it also has no
 * highlights at all, so a moody night shot with a lit window still passes.
 */
export function isNearBlack(luma: FrameLuma | undefined): boolean {
  if (!luma) return true;
  if (luma.avg < 2) return true;
  return luma.avg < 8 && luma.max < 48;
}

export async function isBlackMedia(ffmpeg: string, file: string): Promise<boolean> {
  return isNearBlack(await measureLuma(ffmpeg, file));
}

/**
 * Extract the last *usable* frame of a clip for first/last-frame chaining.
 *
 * A plain `-sseof -0.15` grab returns the fade-to-black frame many shots end
 * on, which poisons the next shot's first frame. Step backwards until a frame
 * with real luma is found; return undefined when the clip is black at every
 * sampled offset so callers can skip chaining instead of injecting black.
 */
export async function extractLastUsableFrame(options: {
  ffmpeg: string;
  clipPath: string;
  output: string;
  offsetsSec?: number[];
}): Promise<string | undefined> {
  const { ffmpeg, clipPath, output } = options;
  if (!clipPath || !fs.existsSync(clipPath) || fs.statSync(clipPath).size === 0) return undefined;
  const offsets = options.offsetsSec ?? [-0.15, -0.5, -1, -1.5, -2.5];
  const dir = path.dirname(output);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(output, path.extname(output));
  for (const [index, offset] of offsets.entries()) {
    const candidate = path.join(dir, `.${base}-candidate-${index}.png`);
    const result = await run(
      ["-y", "-sseof", String(offset), "-i", clipPath, "-frames:v", "1", "-q:v", "2", candidate],
      { command: ffmpeg, timeoutSec: 60 },
    );
    const usable = result.code === 0 && fs.existsSync(candidate) && !(await isBlackMedia(ffmpeg, candidate));
    if (usable) {
      fs.renameSync(candidate, output);
      return output;
    }
    fs.rmSync(candidate, { force: true });
  }
  return undefined;
}
