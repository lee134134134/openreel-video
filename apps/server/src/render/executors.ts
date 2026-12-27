import * as fs from "node:fs";
import * as path from "node:path";
import type { AssemblyAudioTrack, AssemblySubtitleSpan } from "@openreel/plugin-sdk";
import type { RenderJobRow } from "./render.service";
import { buildAssembleArgs, buildTranscodeArgs, collectSubtitleSpans, type AssembleSegment, type AssembleArgsInput } from "./args";
import { buildSubtitleAss, detectSubtitleSupport } from "./subtitles";
import { defaultDrawtextFont, hasAudioStreamUse, hasVideoStreamUse, probeVideoDurationUse, run } from "./ffmpeg.utils";
import { buildLoudnormFilter, normalizeLoudnessTarget, type LoudnessTarget } from "./loudness.util";
import { normalizeAudioEnhance, type AudioEnhanceSetting } from "./audio-enhance.util";
import {
  chunkPaths,
  cleanChunkDirectory,
  computeChunkSignature,
  isUsableChunkFile,
  readChunkManifest,
  writeChunkManifest,
  type RenderChunkManifest,
  type RenderChunkRecord,
} from "./chunk-signature";

export interface RenderExecutionOptions {
  jobsDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** Optional stage text (chunk resume/build progress) for queue status rows. */
  onStage?: (stage: string) => void;
  /** Seconds per assembly chunk; defaults to OPENREEL_RENDER_CHUNK_SECONDS or 10. */
  chunkSeconds?: number;
}

export interface RenderExecutionResult {
  outputPath: string;
  outputUrl: string;
  /** Non-fatal notices, e.g. captions skipped because ffmpeg lacks drawtext/libass. */
  warnings: string[];
  /** Chunk accounting for resumable assembly renders. */
  chunks?: { total: number; reused: number };
}

interface ChunkPlan {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  segments: AssembleSegment[];
}

type ChunkAudioTrack = AssemblyAudioTrack & { seekSec?: number };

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

function resolveChunkSeconds(options: RenderExecutionOptions): number {
  const raw = options.chunkSeconds ?? Number(process.env.OPENREEL_RENDER_CHUNK_SECONDS ?? 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 10;
}

function segmentDurationSec(segment: AssembleSegment): number {
  if (segment.durationSec && segment.durationSec > 0) return segment.durationSec;
  if (segment.endSec !== undefined) return Math.max(0, segment.endSec - (segment.startSec ?? 0));
  return 0;
}

/** Partition segments at segment boundaries so chunks can resume independently. */
function partitionSegments(segments: AssembleSegment[], chunkSeconds: number): ChunkPlan[] {
  const plans: ChunkPlan[] = [];
  let chunkStart = 0;
  let current: AssembleSegment[] = [];
  let currentDuration = 0;
  const flush = (): void => {
    if (!current.length) return;
    plans.push({
      index: plans.length,
      startSec: chunkStart,
      endSec: chunkStart + currentDuration,
      durationSec: currentDuration,
      segments: current,
    });
    chunkStart += currentDuration;
    current = [];
    currentDuration = 0;
  };
  for (const segment of segments) {
    current.push(segment);
    currentDuration += segmentDurationSec(segment);
    if (currentDuration >= chunkSeconds) flush();
  }
  flush();
  if (!plans.length) {
    plans.push({ index: 0, startSec: 0, endSec: 0, durationSec: 0, segments });
  }
  return plans;
}

function chunkFileName(index: number, ext: string): string {
  return `chunk-${String(index).padStart(3, "0")}.${ext}`;
}

function sliceSubtitleSpans(spans: AssemblySubtitleSpan[], startSec: number, endSec: number): AssemblySubtitleSpan[] {
  const sliced: AssemblySubtitleSpan[] = [];
  for (const span of spans) {
    const start = Math.max(span.startSec, startSec);
    const end = Math.min(span.endSec, endSec);
    if (end <= start) continue;
    sliced.push({
      text: span.text,
      startSec: Math.max(0, start - startSec),
      endSec: Math.max(0, end - startSec),
    });
  }
  return sliced;
}

function chunkAudioTracks(
  tracks: AssemblyAudioTrack[],
  durations: Map<string, number | undefined>,
  startSec: number,
  endSec: number,
): ChunkAudioTrack[] {
  const result: ChunkAudioTrack[] = [];
  for (const track of tracks) {
    const delay = Math.max(0, Number(track.delaySec ?? 0) || 0);
    const knownDuration = track.loop ? undefined : durations.get(track.fileRef);
    const trackEnd = knownDuration !== undefined ? delay + knownDuration : Number.POSITIVE_INFINITY;
    if (delay >= endSec - 0.001) continue;
    if (!track.loop && Number.isFinite(trackEnd) && trackEnd <= startSec + 0.001) continue;
    result.push({
      ...track,
      delaySec: Math.max(0, delay - startSec),
      seekSec: Math.max(0, startSec - delay),
    });
  }
  return result;
}

function segmentInputFiles(segment: AssembleSegment): string[] {
  const files: string[] = [];
  const media = segment.path ?? segment.fileRef;
  if (media) files.push(media);
  if (segment.audioPath) files.push(segment.audioPath);
  if (segment.still) files.push(segment.still);
  for (const frame of segment.frames ?? []) files.push(frame);
  return files;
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
      shotRole: item.shotRole === "aroll" || item.shotRole === "broll" || item.shotRole === "pip"
        ? item.shotRole
        : undefined,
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
  const report = options.onProgress ?? (() => undefined);
  const warnings: string[] = [];
  let totalDuration: number | undefined;
  let renderAndFinalize: () => Promise<{ chunks?: { total: number; reused: number } } | void>;

  if (job.kind === "transcode") {
    // Single-pass transcode: chunking would duplicate output-side filtering
    // (`loudnorm`, scaling) at every cut. The `.part` rename guarantees atomic
    // output; a restarted transcode simply re-encodes the single input.
    const inputFiles = Array.isArray(payload.inputFiles) ? payload.inputFiles as Array<Record<string, unknown>> : [];
    const input = String(payload.input ?? inputFiles[0]?.path ?? "");
    if (!input) throw new Error("转码任务缺少输入文件");
    try { totalDuration = await probeVideoDurationUse(options.ffprobePath, input); } catch { totalDuration = undefined; }
    const transcode = (payload.transcodeOptions ?? payload) as Record<string, unknown>;
    const args = buildTranscodeArgs({
      input,
      output: encodeTarget,
      crf: numberValue(transcode.crfLevel ?? transcode.crf),
      preset: transcode.preset ? String(transcode.preset) : undefined,
      scaleWidth: numberValue(transcode.scaleWidth),
      scaleHeight: numberValue(transcode.scaleHeight),
      fps: numberValue(transcode.fps),
      loudness: normalizeLoudnessTarget(transcode.loudness ?? payload.loudness),
      audioEnhance: (transcode.audioEnhance ?? payload.audioEnhance) as AudioEnhanceSetting | undefined,
    });
    renderAndFinalize = async () => {
      const result = await run(["-progress", "pipe:2", "-nostats", ...args], {
        command: options.ffmpegPath,
        signal: options.signal,
        timeoutSec: Math.max(120, (totalDuration ?? 60) * 20),
        onStderr: progressReader(totalDuration, report),
      });
      if (result.code !== 0 || !fs.existsSync(encodeTarget)) {
        throw new Error(`FFmpeg 渲染失败 (code ${result.code}): ${result.stderr.slice(-1800)}`);
      }
      fs.renameSync(encodeTarget, output);
    };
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
    totalDuration = segments.reduce((sum, segment) => sum + segmentDurationSec(segment), 0);
    const width = numberValue(payload.width) ?? 1280;
    const height = numberValue(payload.height) ?? 720;
    const fps = numberValue(payload.fps) ?? 30;
    const loudnessTarget = normalizeLoudnessTarget(payload.loudness);
    const rawAudioEnhance = payload.audioEnhance as AudioEnhanceSetting | undefined;
    const audioEnhance = normalizeAudioEnhance(rawAudioEnhance);
    const audioEnhanceFilter = audioEnhance?.filter;
    const explicitSubtitles = (payload.subtitles ?? []) as AssemblySubtitleSpan[];
    const assembleBase: AssembleArgsInput = {
      output: encodeTarget,
      segments,
      audioTracks,
      subtitles: explicitSubtitles,
      width,
      height,
      fps,
      loudness: loudnessTarget,
      audioEnhance: rawAudioEnhance,
    };
    // Choose the subtitle filter the local FFmpeg actually supports: drawtext
    // needs libfreetype, many builds only ship libass. When neither exists we
    // still render the video, but surface an explicit warning (persisted on the
    // render job and copied into the videogen job) instead of silently dropping
    // captions.
    const support = await detectSubtitleSupport(options.ffmpegPath);
    const subtitleSpans = collectSubtitleSpans(assembleBase).spans;
    if (!subtitleSpans.length) {
      // no captions to burn
    } else if (support === "none") {
      warnings.push(
        `当前 FFmpeg 不支持 drawtext/subtitles 字幕滤镜（${options.ffmpegPath}），已跳过 ${subtitleSpans.length} 条字幕烧录；请安装带 libfreetype/libass 的 FFmpeg 并设置 FFMPEG_PATH`,
      );
    } else {
      console.info(
        `[render] job=${job.id} subtitles=${subtitleSpans.length} filter=${support} ffmpeg=${options.ffmpegPath}`,
      );
    }
    const font = defaultDrawtextFont();
    const chunkSeconds = resolveChunkSeconds(options);
    const plans = partitionSegments(segments, chunkSeconds);
    const extension = output.endsWith(".webm") ? "webm" : "mp4";
    const hasAudio = audioTracks.length > 0 || segments.some((segment) => Boolean(segment.audioPath));
    const inputFiles = new Set<string>();
    for (const segment of segments) for (const file of segmentInputFiles(segment)) inputFiles.add(file);
    for (const track of audioTracks) inputFiles.add(track.fileRef);
    const signatureSettings = {
      kind: job.kind,
      format: job.outputFormat,
      width,
      height,
      fps,
      loudness: loudnessTarget ?? null,
      audioEnhance: audioEnhanceFilter ?? null,
      segments,
      audioTracks,
      subtitles: explicitSubtitles,
      subtitleSupport: support,
      chunkSeconds,
    };
    const signature = await computeChunkSignature(job.kind, signatureSettings as Record<string, unknown>, [...inputFiles]);
    const paths = chunkPaths(options.jobsDir, job.id);
    let manifest: RenderChunkManifest;
    const completed = new Map<number, string>();
    const existing = readChunkManifest(paths.dir);
    if (
      existing &&
      existing.signature === signature.signature &&
      existing.totalChunks === plans.length &&
      existing.chunkSeconds === chunkSeconds &&
      existing.kind === job.kind
    ) {
      const keep = new Set<string>();
      const valid: RenderChunkRecord[] = [];
      for (const record of existing.chunks) {
        const plan = plans[record.index];
        if (!plan || record.status !== "done") continue;
        const expected = chunkFileName(record.index, extension);
        if (record.file !== expected) continue;
        if (!isUsableChunkFile(path.join(paths.dir, record.file))) continue;
        valid.push({ ...record, file: expected });
        keep.add(expected);
        completed.set(record.index, expected);
      }
      fs.mkdirSync(paths.dir, { recursive: true });
      cleanChunkDirectory(paths.dir, keep);
      manifest = {
        version: 1,
        jobId: job.id,
        kind: job.kind,
        signature: signature.signature,
        chunkSeconds,
        totalChunks: plans.length,
        chunks: valid.sort((a, b) => a.index - b.index),
      };
      writeChunkManifest(paths.dir, manifest);
    } else {
      // Settings or input changed: stale chunks must never be stitched into
      // the new output.
      fs.rmSync(paths.dir, { recursive: true, force: true });
      fs.mkdirSync(paths.dir, { recursive: true });
      manifest = {
        version: 1,
        jobId: job.id,
        kind: job.kind,
        signature: signature.signature,
        chunkSeconds,
        totalChunks: plans.length,
        chunks: [],
      };
      writeChunkManifest(paths.dir, manifest);
    }
    const reused = completed.size;
    options.onStage?.(
      reused > 0
        ? `恢复渲染：复用 ${reused}/${plans.length} 分块`
        : `分块渲染：共 ${plans.length} 块`,
    );

    const trackDurations = new Map<string, number | undefined>();
    for (const track of audioTracks) {
      if (trackDurations.has(track.fileRef)) continue;
      trackDurations.set(
        track.fileRef,
        await probeVideoDurationUse(options.ffprobePath, track.fileRef).catch(() => undefined),
      );
    }
    const allSubtitleSpans = subtitleSpans;
    const setTimeoutFor = (seconds: number): number => Math.max(120, seconds * 20);
    const runFfmpeg = async (
      args: string[],
      timeoutSec: number,
      onStderr?: (chunk: string) => void,
    ): Promise<void> => {
      const result = await run(args, {
        command: options.ffmpegPath,
        signal: options.signal,
        timeoutSec,
        onStderr,
      });
      if (result.code !== 0) {
        throw new Error(`FFmpeg 渲染失败 (code ${result.code}): ${result.stderr.slice(-1800)}`);
      }
    };

    renderAndFinalize = async () => {
      for (const plan of plans) {
        const fileName = chunkFileName(plan.index, extension);
        const chunkFile = path.join(paths.dir, fileName);
        if (!completed.has(plan.index)) {
          if (options.signal?.aborted) throw new Error("渲染已取消");
          const partFile = path.join(paths.dir, `${fileName}.part.${extension}`);
          fs.rmSync(partFile, { force: true });
          const chunkSegments = plan.segments.map((segment) => ({ ...segment, subtitle: undefined }));
          const chunkSubtitles = sliceSubtitleSpans(allSubtitleSpans, plan.startSec, plan.endSec);
          const chunkInput: AssembleArgsInput = {
            ...assembleBase,
            output: partFile,
            segments: chunkSegments,
            audioTracks: chunkAudioTracks(audioTracks, trackDurations, plan.startSec, plan.endSec),
            subtitles: chunkSubtitles,
            // Loudness/audio enhancement are applied once after concatenation
            // so chunk seams do not get independent gain/denoise stages.
            loudness: undefined,
            audioEnhance: undefined,
          };
          let chunkArgs: string[];
          if (support === "drawtext" && chunkSubtitles.length) {
            chunkArgs = buildAssembleArgs({ ...chunkInput, subtitleMode: "drawtext" });
          } else if (support === "ass" && chunkSubtitles.length) {
            const assFile = path.join(paths.dir, `chunk-${String(plan.index).padStart(3, "0")}.ass`);
            fs.writeFileSync(assFile, buildSubtitleAss(chunkSubtitles, width, height, font));
            chunkArgs = buildAssembleArgs({ ...chunkInput, subtitleMode: "ass", subtitleFile: assFile });
          } else {
            chunkArgs = buildAssembleArgs({ ...chunkInput, subtitleMode: "none" });
          }
          const chunkReport = (fraction: number): void => {
            report(0.02 + ((plan.index + fraction) / plans.length) * 0.9);
          };
          await runFfmpeg(
            ["-progress", "pipe:2", "-nostats", ...chunkArgs],
            setTimeoutFor(plan.durationSec || (totalDuration ?? 60)),
            progressReader(plan.durationSec || totalDuration, chunkReport),
          );
          if (!fs.existsSync(partFile) || !isUsableChunkFile(partFile)) {
            throw new Error(`FFmpeg 分块 ${plan.index + 1}/${plans.length} 未产出有效文件`);
          }
          fs.renameSync(partFile, chunkFile);
          completed.set(plan.index, fileName);
          manifest.chunks = [
            ...manifest.chunks.filter((record) => record.index !== plan.index),
            {
              index: plan.index,
              startSec: plan.startSec,
              endSec: plan.endSec,
              file: fileName,
              status: "done" as const,
              durationSec: plan.durationSec,
            },
          ].sort((a, b) => a.index - b.index);
          manifest = { ...manifest, chunks: manifest.chunks };
          writeChunkManifest(paths.dir, manifest);
          options.onStage?.(`分块渲染 ${plan.index + 1}/${plans.length} 完成`);
        }
        report(((plan.index + 1) / plans.length) * 0.92);
      }
      const chunkFiles = plans.map((plan) => {
        const file = completed.get(plan.index);
        if (!file) throw new Error(`分块 ${plan.index + 1}/${plans.length} 缺失`);
        return path.join(paths.dir, file);
      });
      const needsFinalAudio = Boolean((loudnessTarget || audioEnhanceFilter) && hasAudio);
      const finalAudioFilter = `${[
        audioEnhanceFilter,
        loudnessTarget ? buildLoudnormFilter(loudnessTarget) : undefined,
      ].filter(Boolean).join(",")},aresample=48000`;
      const totalTimeout = setTimeoutFor(totalDuration ?? 60);
      if (plans.length === 1) {
        if (needsFinalAudio) {
          await runFfmpeg([
            "-y", "-i", chunkFiles[0], "-map", "0:v:0", "-map", "0:a:0?",
            "-c:v", "copy",
            "-af", finalAudioFilter,
            "-c:a", "aac",
            ...(extension === "mp4" ? ["-movflags", "+faststart"] : []),
            encodeTarget,
          ], totalTimeout);
        } else if (extension === "webm" || extension === "mp4") {
          fs.copyFileSync(chunkFiles[0], encodeTarget);
        }
      } else {
        const listFile = path.join(paths.dir, "concat.txt");
        const list = plans.map((plan) => `file '${chunkFileName(plan.index, extension)}'`).join("\n");
        fs.writeFileSync(listFile, `${list}\n`);
        if (needsFinalAudio) {
          const concatTemp = path.join(options.jobsDir, `${job.id}-concat.tmp.${extension}`);
          fs.rmSync(concatTemp, { force: true });
          try {
            await runFfmpeg([
              "-y", "-f", "concat", "-safe", "0", "-i", listFile,
              "-c", "copy", concatTemp,
            ], totalTimeout);
            await runFfmpeg([
              "-y", "-i", concatTemp, "-map", "0:v:0", "-map", "0:a:0?",
              "-c:v", "copy",
              "-af", finalAudioFilter,
              "-c:a", "aac",
              ...(extension === "mp4" ? ["-movflags", "+faststart"] : []),
              encodeTarget,
            ], totalTimeout);
          } finally {
            fs.rmSync(concatTemp, { force: true });
          }
        } else {
          await runFfmpeg([
            "-y", "-f", "concat", "-safe", "0", "-i", listFile,
            "-c", "copy",
            ...(extension === "mp4" ? ["-movflags", "+faststart"] : []),
            encodeTarget,
          ], totalTimeout);
        }
      }
      if (!fs.existsSync(encodeTarget) || !isUsableChunkFile(encodeTarget)) {
        throw new Error("FFmpeg 合成未产出有效输出文件");
      }
      // P2-3 minimal: optional PIP overlay (static image/video) in corner for videogen-compose.
      const pipOverlayRaw = typeof (payload as any).pipOverlay === "string" ? String((payload as any).pipOverlay).trim() : "";
      const pipOverlayResolved = (() => {
        if (!pipOverlayRaw) return "";
        if (fs.existsSync(pipOverlayRaw)) return pipOverlayRaw;
        if (pipOverlayRaw.startsWith("/api/files/")) {
          const dataDir = path.dirname(options.jobsDir);
          const p = path.join(dataDir, pipOverlayRaw.slice("/api/files/".length));
          if (fs.existsSync(p)) return p;
        }
        const abs = path.isAbsolute(pipOverlayRaw) ? pipOverlayRaw : path.resolve(process.cwd(), pipOverlayRaw);
        return fs.existsSync(abs) ? abs : "";
      })();
      if (pipOverlayResolved) {
        const pipPosRaw = String((payload as any).pipPosition ?? "right-bottom");
        const pipPos = ["left-top", "right-top", "left-bottom", "right-bottom"].includes(pipPosRaw)
          ? pipPosRaw
          : "right-bottom";
        const roleMetadataPresent = segments.some((segment) => segment.shotRole !== undefined);
        const pipIntervals: Array<{ startSec: number; endSec: number }> = [];
        let timelineCursor = 0;
        for (const segment of segments) {
          const durationSec = segmentDurationSec(segment);
          if (segment.shotRole === "pip" || !roleMetadataPresent) {
            pipIntervals.push({ startSec: timelineCursor, endSec: timelineCursor + durationSec });
          }
          timelineCursor += durationSec;
        }
        const margin = 24;
        const pipW = Math.max(120, Math.round(width * 0.22));
        const pipH = Math.max(120, Math.round(height * 0.28));
        const x = pipPos.includes("left") ? String(margin) : `main_w-overlay_w-${margin}`;
        const y = pipPos.includes("top") ? String(margin) : `main_h-overlay_h-${margin}`;
        const pipTmp = path.join(options.jobsDir, `${job.id}-pip.tmp.${extension}`);
        fs.rmSync(pipTmp, { force: true });
        const pipIsImage = /\.(png|jpe?g|webp|bmp)$/i.test(pipOverlayResolved);
        const overlayInput = pipIsImage
          ? ["-loop", "1", "-framerate", String(fps), "-t", String(Math.max(1, totalDuration ?? 1)), "-i", pipOverlayResolved]
          : ["-stream_loop", "-1", "-i", pipOverlayResolved];
        const enable = pipIntervals
          .map(({ startSec, endSec }) => `between(t,${startSec.toFixed(3)},${endSec.toFixed(3)})`)
          .join("+");
        const filter = `[1:v]scale=${pipW}:${pipH}:force_original_aspect_ratio=decrease,pad=${pipW}:${pipH}:(ow-iw)/2:(oh-ih)/2:color=black@0.0,format=rgba[vpip];[0:v][vpip]overlay=${x}:${y}:shortest=1${enable ? `:enable='${enable}'` : ""}[v]`;
        try {
          await runFfmpeg([
            "-y", "-i", encodeTarget,
            ...overlayInput,
            "-filter_complex", filter,
            "-map", "[v]", "-map", "0:a?",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-c:a", "copy",
            ...(extension === "mp4" ? ["-movflags", "+faststart"] : []),
            "-t", String(Math.max(1, totalDuration ?? 1)),
            pipTmp,
          ], totalTimeout);
          if (fs.existsSync(pipTmp) && isUsableChunkFile(pipTmp)) {
            fs.rmSync(encodeTarget, { force: true });
            fs.renameSync(pipTmp, encodeTarget);
          }
        } finally {
          fs.rmSync(pipTmp, { force: true });
        }
      }
      fs.renameSync(encodeTarget, output);
      return { chunks: { total: plans.length, reused } };
    };
  } else {
    throw new Error(`未知渲染任务类型: ${job.kind}`);
  }

  try {
    const outcome = await renderAndFinalize();
    report(0.99);
    return {
      outputPath: output,
      outputUrl: `/api/files/jobs/${path.basename(output)}`,
      warnings,
      ...(outcome?.chunks ? { chunks: outcome.chunks } : {}),
    };
  } catch (error) {
    fs.rmSync(encodeTarget, { force: true });
    throw error;
  }
}
