import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { resolveFfmpegPath, resolveFfprobePath } from "./ffmpeg-path";
import { parseAudioStreams, type AudioStreamInfo } from "./probe-streams";

export interface VideoStreamInfo {
  index: number;
  codec: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  pixelFormat?: string;
  durationSec?: number;
}

export interface MediaProbeResult {
  path: string;
  format: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  bitrateKbps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  videoStreams: VideoStreamInfo[];
  audioStreams: AudioStreamInfo[];
  metadata: Record<string, string>;
}

function parseFps(raw: string | undefined): number | undefined {
  if (!raw || raw === "0/0") return undefined;
  const [num, den] = raw.split("/").map((v) => Number(v));
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return undefined;
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 1000) / 1000 : undefined;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseFfprobeJson(stdout: string, srcPath: string, sizeBytes: number | null): MediaProbeResult | null {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const format = parsed?.format ?? {};
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const videoStreams: VideoStreamInfo[] = [];
  const audioStreams: AudioStreamInfo[] = [];

  for (const s of streams) {
    if (s?.codec_type === "video") {
      const fps = parseFps(s.avg_frame_rate) ?? parseFps(s.r_frame_rate);
      const bitrate = toNumber(s.bit_rate);
      const duration = toNumber(s.duration) ?? toNumber(format.duration);
      videoStreams.push({
        index: Number(s.index ?? 0),
        codec: String(s.codec_name ?? "unknown"),
        width: toNumber(s.width) ?? undefined,
        height: toNumber(s.height) ?? undefined,
        fps,
        bitrateKbps: bitrate ? Math.round(bitrate / 1000) : undefined,
        pixelFormat: typeof s.pix_fmt === "string" ? s.pix_fmt : undefined,
        durationSec: duration ?? undefined,
      });
    } else if (s?.codec_type === "audio") {
      audioStreams.push({
        index: Number(s.index ?? 0),
        codec: String(s.codec_name ?? "unknown"),
        channels: Number(s.channels ?? 2),
        sampleRate: Number(s.sample_rate ?? 0),
        language:
          typeof s?.tags?.language === "string" && s.tags.language !== "und"
            ? s.tags.language
            : undefined,
      });
    }
  }

  const durationSec = toNumber(format.duration);
  const bitrate = toNumber(format.bit_rate);
  const tags = format.tags && typeof format.tags === "object" ? format.tags : {};
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (typeof v === "string") metadata[k] = v;
  }

  return {
    path: srcPath,
    format: typeof format.format_name === "string" ? format.format_name : null,
    durationSec,
    sizeBytes: toNumber(format.size) ?? sizeBytes,
    bitrateKbps: bitrate ? Math.round(bitrate / 1000) : null,
    hasVideo: videoStreams.length > 0,
    hasAudio: audioStreams.length > 0,
    videoStreams,
    audioStreams,
    metadata,
  };
}

function runCapture(cmd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    proc.on("error", () => resolve({ code: null, stdout, stderr }));
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseDurationFromFfmpeg(stderr: string): number | null {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const total = h * 3600 + min * 60 + sec;
  return Number.isFinite(total) ? total : null;
}

async function probeWithFfmpeg(srcPath: string, sizeBytes: number | null): Promise<MediaProbeResult> {
  const { stderr } = await runCapture(resolveFfmpegPath(), ["-hide_banner", "-i", srcPath]);
  const audioStreams = parseAudioStreams(stderr);
  const hasVideo = /Video:/.test(stderr);
  const videoStreams: VideoStreamInfo[] = [];
  if (hasVideo) {
    for (const line of stderr.split(/\r?\n/)) {
      if (!/Video:/.test(line)) continue;
      const indexMatch = /Stream #\d+:(\d+)/.exec(line);
      const codecMatch = /Video:\s*([A-Za-z0-9_]+)/.exec(line);
      const dimMatch = /(\d{2,5})x(\d{2,5})/.exec(line);
      const fpsMatch = /([0-9.]+)\s*fps/.exec(line);
      videoStreams.push({
        index: indexMatch ? Number(indexMatch[1]) : 0,
        codec: codecMatch?.[1] ?? "unknown",
        width: dimMatch ? Number(dimMatch[1]) : undefined,
        height: dimMatch ? Number(dimMatch[2]) : undefined,
        fps: fpsMatch ? Number(fpsMatch[1]) : undefined,
      });
    }
  }
  return {
    path: srcPath,
    format: null,
    durationSec: parseDurationFromFfmpeg(stderr),
    sizeBytes,
    bitrateKbps: null,
    hasVideo,
    hasAudio: audioStreams.length > 0,
    videoStreams,
    audioStreams,
    metadata: {},
  };
}

export async function probeMedia(srcPath: string): Promise<MediaProbeResult> {
  let sizeBytes: number | null = null;
  try {
    sizeBytes = (await fs.stat(srcPath)).size;
  } catch {
    sizeBytes = null;
  }

  const ffprobe = resolveFfprobePath();
  const { stdout } = await runCapture(ffprobe, [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    srcPath,
  ]);
  const parsed = parseFfprobeJson(stdout, srcPath, sizeBytes);
  if (parsed) return parsed;
  return probeWithFfmpeg(srcPath, sizeBytes);
}
