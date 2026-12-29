import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  LoudnessSetting,
  VideogenAspectRatio,
  VideogenClipRendition,
  VideogenJobDTO,
  VideogenUpscaleRendition,
} from "@openreel/plugin-sdk";
import { SettingsService } from "../config/settings.module";
import { hasAudioStreamUse, probeVideoDurationUse, run } from "../render/ffmpeg.utils";
import { buildLoudnormFilter, normalizeLoudnessTarget } from "../render/loudness.util";
import { StorageService } from "../storage/storage.service";
import { dimsFor } from "./videogen.service";

export interface ExtractClipsInput {
  /** Number of short clips to cut (1–4, default 2). */
  count?: number;
  /** Target length of each clip in seconds (15–300, default 300 = ≤5 分钟). */
  targetDurationSec?: number;
  /** Output canvas of the cut-down clips (default 9:16 for short-video platforms). */
  aspectRatio?: VideogenAspectRatio;
  /**
   * EBU R128 normalization for the cut clips. Defaults to the short-video
   * preset (-14 LUFS / -1 dBTP); pass `false` to keep the source loudness.
   */
  loudness?: LoudnessSetting;
}

export interface ExtractClipsResult {
  jobId: string;
  sourceUrl: string;
  aspectRatio: VideogenAspectRatio;
  targetDurationSec: number;
  clips: VideogenClipRendition[];
}

const CLIP_ASPECTS = new Set<VideogenAspectRatio>(["9:16", "1:1", "16:9"]);
const MAX_CLIPS = 4;
const MIN_CLIP_SEC = 5;

/**
 * Post-processing on a finished job video:
 *  - 480p review cut → 720p publish rendition (lanczos upscale + H.264/AAC).
 *  - Up to 5 minute short-video cut-downs cropped to 9:16 (Kuaishou/Douyin/XHS).
 *
 * Runs are serialized in-process so two clicks never fight for CPU, and the
 * outputs land next to the source in `<data>/jobs/` so `/api/files/jobs/…`
 * serves them without touching the database schema.
 */
@Injectable()
export class VideoPostprocessService {
  private readonly logger = new Logger(VideoPostprocessService.name);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  /** 480p (or lower) review cut → 720p publish rendition. */
  upscaleTo720(job: VideogenJobDTO, options: { loudness?: LoudnessSetting } = {}): Promise<VideogenUpscaleRendition> {
    return this.enqueue(() => this.runUpscale(job, options));
  }

  /** Cut one or more up-to-5-minute short clips out of a finished long video. */
  extractClips(job: VideogenJobDTO, input: ExtractClipsInput = {}): Promise<ExtractClipsResult> {
    return this.enqueue(() => this.runExtractClips(job, input));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async runUpscale(
    job: VideogenJobDTO,
    options: { loudness?: LoudnessSetting } = {},
  ): Promise<VideogenUpscaleRendition> {
    if (job.state !== "done") {
      throw new ConflictException("仅已完成且可审片的 480p 成片可以生成 720p 发布版");
    }
    if (job.reviewStatus !== "approved") {
      const state = job.reviewStatus === "rejected" ? "已驳回" : "待审核";
      throw new ConflictException(`480p 审片成片审核通过后才能生成 720p 发布版（当前：${state}）`);
    }
    if (job.eval?.passed !== true) {
      throw new ConflictException("整片 eval 通过后才能生成 720p 发布版");
    }
    if (Number(job.plan?.options?.resolution ?? 0) !== 480) {
      throw new ConflictException("仅支持从 480p 审片成片高清化到 720p 发布版");
    }
    const input = this.resolveJobVideo(job);
    const aspectRatio = job.plan?.options?.aspectRatio ?? "16:9";
    const { width, height } = dimsFor(aspectRatio, 720);
    const dir = path.dirname(input);
    const base = path.basename(input, path.extname(input));
    const output = path.join(dir, `${base}-720p.mp4`);
    const filter = `scale=${width}:${height}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
    const ffprobe = this.settings.settings.ffprobePath || "ffprobe";
    // Publish renditions default to the short-video loudness target (-14 LUFS);
    // pass `{loudness:false}` to keep the source mix untouched.
    const loudness = normalizeLoudnessTarget(options.loudness ?? "short-video");
    const normalizeAudio = Boolean(loudness) && (await hasAudioStreamUse(ffprobe, input));
    const started = Date.now();
    const audioArgs = normalizeAudio && loudness
      ? ["-af", `${buildLoudnormFilter(loudness)},aresample=48000`]
      : [];
    const result = await run([
      "-y",
      "-i", input,
      "-vf", filter,
      "-map", "0:v:0",
      "-map", "0:a?",
      ...audioArgs,
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      output,
    ], { command: this.settings.settings.ffmpegPath, timeoutSec: 1800 });
    if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`720p 转码失败: ${result.stderr.slice(-400)}`);
    }
    const outputDuration = await probeVideoDurationUse(ffprobe, output).catch(() => undefined);
    const sourceDuration = Number(job.durationSec) || undefined;
    if (outputDuration && sourceDuration && Math.abs(outputDuration - sourceDuration) > 0.5) {
      this.logger.warn(`upscale duration drift: source=${sourceDuration}s output=${outputDuration}s job=${job.id}`);
    }
    this.logger.log(`upscaled ${path.basename(input)} → ${path.basename(output)} (${width}x${height}) in ${Date.now() - started}ms`);
    return {
      jobId: job.id,
      url: this.urlFor(output),
      sourceUrl: job.reviewCutUrl ?? job.videoUrl ?? this.urlFor(input),
      resolution: 720,
      width,
      height,
      aspectRatio,
      durationSec: outputDuration ?? sourceDuration,
      codec: "h264",
    };
  }

  private async runExtractClips(job: VideogenJobDTO, input: ExtractClipsInput): Promise<ExtractClipsResult> {
    const source = this.resolveJobVideo(job);
    const totalSec = await probeVideoDurationUse(this.settings.settings.ffprobePath || "ffprobe", source).catch(() => 0);
    if (!Number.isFinite(totalSec) || totalSec <= 0) {
      throw new Error("无法读取成片时长，无法切分短视频");
    }
    const aspectRatio: VideogenAspectRatio = CLIP_ASPECTS.has(input.aspectRatio as VideogenAspectRatio)
      ? (input.aspectRatio as VideogenAspectRatio)
      : "9:16";
    const targetDurationSec = Math.max(15, Math.min(300, Math.round(Number(input.targetDurationSec) || 300)));
    const requestedCount = Math.max(1, Math.min(MAX_CLIPS, Math.round(Number(input.count) || 2)));
    const clipLength = Math.min(targetDurationSec, Math.max(MIN_CLIP_SEC, totalSec));
    const count = totalSec <= clipLength + 0.5 ? 1 : requestedCount;
    const { width, height } = this.clipDims(aspectRatio);
    const filter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
    const ffprobe = this.settings.settings.ffprobePath || "ffprobe";
    const loudness = normalizeLoudnessTarget(input.loudness ?? "short-video");
    const normalizeAudio = Boolean(loudness) && (await hasAudioStreamUse(ffprobe, source));
    const audioArgs = normalizeAudio && loudness
      ? ["-af", `${buildLoudnormFilter(loudness)},aresample=48000`]
      : [];
    const boundaries = this.sceneBoundaries(job);
    const dir = path.dirname(source);
    const base = path.basename(source, path.extname(source));
    const aspectTag = aspectRatio.replace(":", "x");
    const clips: VideogenClipRendition[] = [];

    for (let index = 0; index < count; index += 1) {
      const rawStart = count === 1
        ? 0
        : (totalSec - clipLength) * (index / Math.max(1, count - 1));
      const snapped = this.snapToBoundary(rawStart, boundaries, clipLength, totalSec);
      const startSec = Math.round(snapped.start * 10) / 10;
      const durationSec = Math.round(Math.min(clipLength, totalSec - startSec) * 10) / 10;
      const output = path.join(dir, `${base}-clip-${index + 1}-${aspectTag}.mp4`);
      const result = await run([
        "-y",
        "-ss", startSec.toFixed(1),
        "-t", durationSec.toFixed(1),
        "-i", source,
        "-vf", filter,
        ...audioArgs,
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "21",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "160k",
        "-movflags", "+faststart",
        output,
      ], { command: this.settings.settings.ffmpegPath, timeoutSec: 900 });
      if (result.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size === 0) {
        throw new Error(`第 ${index + 1} 段短视频切分失败: ${result.stderr.slice(-400)}`);
      }
      clips.push({
        index,
        title: `${job.plan?.options?.title || "短视频"} · 切片 ${index + 1}`,
        url: this.urlFor(output),
        startSec,
        endSec: Math.round((startSec + durationSec) * 10) / 10,
        durationSec,
        aspectRatio,
        width,
        height,
        sceneAligned: snapped.aligned,
      });
    }
    return {
      jobId: job.id,
      sourceUrl: job.videoUrl ?? this.urlFor(source),
      aspectRatio,
      targetDurationSec,
      clips,
    };
  }

  private clipDims(aspectRatio: VideogenAspectRatio): { width: number; height: number } {
    if (aspectRatio === "9:16") return { width: 720, height: 1280 };
    if (aspectRatio === "1:1") return { width: 720, height: 720 };
    return { width: 1280, height: 720 };
  }

  /** Cumulative scene end times from the plan, used to align clip cuts to shots. */
  private sceneBoundaries(job: VideogenJobDTO): number[] {
    const scenes = job.plan?.scenes ?? [];
    const bounds: number[] = [];
    let cursor = 0;
    for (const scene of scenes) {
      const duration = Number(scene.durationSec) || 0;
      if (duration <= 0) continue;
      cursor += duration;
      bounds.push(Math.round(cursor * 10) / 10);
    }
    return bounds;
  }

  /** Snap a start time to the nearest scene boundary when it stays inside range. */
  private snapToBoundary(
    start: number,
    boundaries: number[],
    clipLength: number,
    totalSec: number,
  ): { start: number; aligned: boolean } {
    if (!boundaries.length) return { start, aligned: false };
    const maxStart = Math.max(0, totalSec - clipLength);
    let best: number | null = null;
    for (const boundary of [0, ...boundaries]) {
      if (boundary > maxStart) continue;
      if (best === null || Math.abs(boundary - start) < Math.abs(best - start)) best = boundary;
    }
    if (best !== null && Math.abs(best - start) <= 2) return { start: best, aligned: true };
    return { start, aligned: false };
  }

  private resolveJobVideo(job: VideogenJobDTO): string {
    if (!job.videoUrl) throw new NotFoundException(`videogen job ${job.id} 尚无成片，无法后处理`);
    const raw = job.videoUrl;
    const resolved = raw.startsWith("/api/files/")
      ? this.storage.resolveDataFile(raw.slice("/api/files/".length))
      : this.storage.resolveDataFile(raw);
    const file = resolved ?? path.join(this.storage.jobsDir(), path.basename(raw));
    if (!fs.existsSync(file)) throw new NotFoundException(`成片文件不存在: ${path.basename(file)}`);
    return file;
  }

  /** Map an absolute file under the data dir to its public `/api/files/...` URL. */
  private urlFor(file: string): string {
    const dataDir = path.dirname(this.storage.uploadDir());
    const rel = path.relative(dataDir, file).split(path.sep).join("/");
    return `/api/files/${rel.replace(/^\/+/, "")}`;
  }
}
