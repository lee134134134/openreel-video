import * as fs from "node:fs";
import * as path from "node:path";
import type { AssemblyAudioTrack, AssemblySubtitleSpan } from "@openreel/plugin-sdk";
import type { RenderJobRow } from "./render.service";
import { buildAssembleArgs, buildTranscodeArgs, collectSubtitleSpans, type AssembleSegment } from "./args";
import { buildSubtitleAss, detectSubtitleSupport } from "./subtitles";
import { defaultDrawtextFont, hasAudioStreamUse, hasVideoStreamUse, probeVideoDurationUse, run } from "./ffmpeg.utils";

export interface RenderExecutionOptions {
  jobsDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export interface RenderExecutionResult {
  outputPath: string;
  outputUrl: string;
  /** Non-fatal notices, e.g. captions skipped because ffmpeg lacks drawtext/libass. */
  warnings: string[];
}

export function generateOutputPath(jobsDir: string, id: string, format: string): string {
  return path.join(jobsDir, `${id}.${format === "webm" ? "webm" : "mp4"}`);
}

/** Temp sibling that keeps the real extension, so ffmpeg still infers the muxer. */
function partPath(output: string): string {
  const ext = path.extname(output);
  return ext ? `${output.slice(0, -ext.length)}.part${ext}` : `${output}.part`;
}

function isImagePath(filePath: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(filePath);
}

function numberValue(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseClock(value: string): number | undefined {
  const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return undefined;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function progressReader(total: number | undefined, report: (fraction: number) => void): (chunk: string) => void {
  let buffer = "";
  let last = 0;
  return (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      let seconds: number | undefined;
      if (line.startsWith("out_time=")) seconds = parseClock(line.slice(9));
      if (line.startsWith("out_time_us=") || line.startsWith("out_time_ms=")) {
        const micros = Number(line.slice(line.indexOf("=") + 1));
        if (Number.isFinite(micros)) seconds = micros / 1_000_000;
      }
      if (seconds !== undefined && total && total > 0) {
        last = Math.max(last, Math.min(0.98, seconds / total));
        report(last);
      }
    }
  };
}

async function normalizeSegments(raw: unknown, ffprobePath: string): Promise<AssembleSegment[]> {
  if (!Array.isArray(raw) || !raw.length) throw new Error("渲染任务缺少 segments/clips");
  const segments: AssembleSegment[] = [];
  for (const value of raw) {
    const item = (value ?? {}) as Record<string, unknown>;
    const filePath = String(item.path ?? item.fileRef ?? "");
    if (!filePath) throw new Error("合成片段缺少媒体路径");
    const segment: AssembleSegment = {
      path: filePath,
      startSec: numberValue(item.startSec),
      endSec: numberValue(item.endSec),
      durationSec: numberValue(item.durationSec),
      audioPath: item.audioPath ? String(item.audioPath) : undefined,
      subtitle: item.subtitle ? String(item.subtitle) : undefined,
      motion: item.motion ? String(item.motion) : undefined,
      frames: Array.isArray(item.frames)
        ? item.frames.map((frame) => String(frame ?? "")).filter(Boolean)
        : undefined,
      loop: item.loop === true,
      still: item.still ? String(item.still) : undefined,
    };
    if (!segment.durationSec && segment.endSec === undefined) {
      if (/\.(png|jpe?g|webp|gif)$/i.test(filePath)) segment.durationSec = 5;
      else {
        const probed = await probeVideoDurationUse(ffprobePath, filePath);
        segment.durationSec = Math.max(0.05, probed - (segment.startSec ?? 0));
      }
    }
    segments.push(segment);
  }
  return segments;
}

export async function executeRenderJob(
  job: RenderJobRow,
  payload: Record<string, unknown>,
  options: RenderExecutionOptions,
): Promise<RenderExecutionResult> {
  fs.mkdirSync(options.jobsDir, { recursive: true });
  const output = generateOutputPath(options.jobsDir, job.id, job.outputFormat);
  // Encode into a sibling `.part` file and publish it with a rename. A crash
  // or cancel can therefore never leave a truncated MP4 at the final URL that
  // the next resume would mistake for a finished render.
  const encodeTarget = partPath(output);
  fs.rmSync(encodeTarget, { force: true });
  let args: string[];
  let totalDuration: number | undefined;
  const warnings: string[] = [];
  if (job.kind === "transcode") {
    const inputFiles = Array.isArray(payload.inputFiles) ? payload.inputFiles as Array<Record<string, unknown>> : [];
    const input = String(payload.input ?? inputFiles[0]?.path ?? "");
    if (!input) throw new Error("转码任务缺少输入文件");
    try { totalDuration = await probeVideoDurationUse(options.ffprobePath, input); } catch { totalDuration = undefined; }
    const transcode = (payload.transcodeOptions ?? payload) as Record<string, unknown>;
    args = buildTranscodeArgs({
      input,
      output: encodeTarget,
      crf: numberValue(transcode.crfLevel ?? transcode.crf),
      preset: transcode.preset ? String(transcode.preset) : undefined,
      scaleWidth: numberValue(transcode.scaleWidth),
      scaleHeight: numberValue(transcode.scaleHeight),
      fps: numberValue(transcode.fps),
    });
  } else if (job.kind === "assembly" || job.kind === "videogen-compose") {
    const segments = await normalizeSegments(job.kind === "videogen-compose" ? payload.clips : payload.segments, options.ffprobePath);
    // Drop segment audio that is missing/no-audio to avoid ffmpeg "[N:a] matches no streams".
    for (const segment of segments) {
      if (!segment.audioPath) continue;
      if (!fs.existsSync(segment.audioPath) || !(await hasAudioStreamUse(options.ffprobePath, segment.audioPath))) {
        segment.audioPath = undefined;
      }
    }
    // A generated clip can be a streamless MP4 (ffmpeg may exit 0 after a failed
    // keyframe concat). Reject it early with a readable message, or fall back to
    // its poster/keyframe stills so one bad clip does not fail the whole film.
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const mediaPath = segment.path ?? segment.fileRef;
      if (!mediaPath || !fs.existsSync(mediaPath)) {
        throw new Error(`片段 ${index + 1} 媒体文件不存在: ${mediaPath || "(空路径)"}`);
      }
      if (isImagePath(mediaPath) || await hasVideoStreamUse(options.ffprobePath, mediaPath)) continue;
      const fallback = [segment.frames?.[0], segment.still].find(
        (candidate): candidate is string =>
          typeof candidate === "string" && fs.existsSync(candidate) && isImagePath(candidate),
      );
      if (!fallback) {
        throw new Error(`片段 ${index + 1} 的视频没有可解码画面（文件可能是空壳）: ${mediaPath}`);
      }
      segment.path = fallback;
      segment.fileRef = undefined;
      segment.frames = (segment.frames ?? []).filter((frame) => fs.existsSync(frame) && isImagePath(frame));
      segment.startSec = 0;
      segment.loop = false;
    }
    const rawAudioTracks = (payload.audioTracks ?? []) as AssemblyAudioTrack[];
    const audioTracks: AssemblyAudioTrack[] = [];
    for (const track of rawAudioTracks) {
      const fileRef = String((track as any)?.fileRef ?? "").trim();
      if (!fileRef) continue;
      if (!fs.existsSync(fileRef) || !(await hasAudioStreamUse(options.ffprobePath, fileRef))) continue;
      audioTracks.push(track);
    }
    totalDuration = segments.reduce((sum, segment) => sum + (segment.durationSec ?? (segment.endSec ?? 0) - (segment.startSec ?? 0)), 0);
    const assembleInput = {
      output: encodeTarget,
      segments,
      audioTracks,
      subtitles: (payload.subtitles ?? []) as AssemblySubtitleSpan[],
      width: numberValue(payload.width) ?? 1280,
      height: numberValue(payload.height) ?? 720,
      fps: numberValue(payload.fps) ?? 30,
    };
    // Choose the subtitle filter the local FFmpeg actually supports: drawtext
    // needs libfreetype, many builds only ship libass. When neither exists we
    // still render the video, but surface an explicit warning (persisted on the
    // render job and copied into the videogen job) instead of silently dropping
    // captions.
    const support = await detectSubtitleSupport(options.ffmpegPath);
    const subtitleSpans = collectSubtitleSpans(assembleInput).spans;
    let subtitleFilter: "drawtext" | "ass" | "none" = "none";
    if (support === "drawtext") {
      subtitleFilter = subtitleSpans.length ? "drawtext" : "none";
      args = buildAssembleArgs({ ...assembleInput, subtitleMode: subtitleFilter });
    } else if (support === "ass" && subtitleSpans.length) {
      const assFile = path.join(options.jobsDir, `${job.id}-subs.ass`);
      fs.writeFileSync(
        assFile,
        buildSubtitleAss(subtitleSpans, assembleInput.width, assembleInput.height, defaultDrawtextFont()),
      );
      subtitleFilter = "ass";
      args = buildAssembleArgs({ ...assembleInput, subtitleMode: "ass", subtitleFile: assFile });
    } else if (subtitleSpans.length) {
      warnings.push(
        `当前 FFmpeg 不支持 drawtext/subtitles 字幕滤镜（${options.ffmpegPath}），已跳过 ${subtitleSpans.length} 条字幕烧录；请安装带 libfreetype/libass 的 FFmpeg 并设置 FFMPEG_PATH`,
      );
      args = buildAssembleArgs({ ...assembleInput, subtitleMode: "none" });
    } else {
      args = buildAssembleArgs({ ...assembleInput, subtitleMode: "none" });
    }
    if (subtitleSpans.length) {
      console.info(
        `[render] job=${job.id} subtitles=${subtitleSpans.length} filter=${subtitleFilter} ffmpeg=${options.ffmpegPath}`,
      );
    }
  } else {
    throw new Error(`未知渲染任务类型: ${job.kind}`);
  }
  const report = options.onProgress ?? (() => undefined);
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run(["-progress", "pipe:2", "-nostats", ...args], {
      command: options.ffmpegPath,
      signal: options.signal,
      timeoutSec: Math.max(120, (totalDuration ?? 60) * 20),
      onStderr: progressReader(totalDuration, report),
    });
    if (result.code !== 0 || !fs.existsSync(encodeTarget)) {
      throw new Error(`FFmpeg 渲染失败 (code ${result.code}): ${result.stderr.slice(-1800)}`);
    }
    fs.renameSync(encodeTarget, output);
  } catch (error) {
    fs.rmSync(encodeTarget, { force: true });
    throw error;
  }
  report(0.99);
  return { outputPath: output, outputUrl: `/api/files/jobs/${path.basename(output)}`, warnings };
}
