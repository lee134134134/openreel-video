/**
 * Server-side render queue contracts. The queue composes final MP4 outputs
 * from (a) videogen plans, (b) uploaded OpenReel exports, (c) raw media
 * assemblies, all via FFmpeg. It does NOT replace the in-browser editor
 * export engines (WebCodecs / desktop native FFmpeg), it complements them.
 */

import type { VideogenPlan } from "./videogen.js";

export type RenderJobKind = "videogen-compose" | "transcode" | "assembly";

export type RenderJobState = "queued" | "running" | "done" | "failed" | "cancelled";

export type RenderOutputFormat = "mp4" | "webm";

/** EBU R128 normalization target. `undefined`/false disables normalization. */
export interface LoudnessTarget {
  targetLufs: number;
  truePeakDb: number;
  /** Loudness range target in LU (default 11). */
  lra?: number;
}

/** Preset names accepted anywhere a loudness target is accepted. */
export type LoudnessPreset = "short-video" | "podcast" | "broadcast";

export type LoudnessSetting = LoudnessTarget | LoudnessPreset | boolean;

/** Local FFmpeg audio cleanup presets (afftdn + high-pass + voice EQ). */
export type AudioEnhancePreset = "voice" | "voice-strong" | "denoise";

export interface AudioEnhanceEqualizerBand {
  frequency: number;
  gainDb: number;
  q?: number;
}

export interface AudioEnhanceTarget {
  preset?: AudioEnhancePreset | "off" | "none";
  /** afftdn noise reduction (0.01..97); false disables the denoise stage. */
  noiseReduction?: number | false;
  /** afftdn noise floor in dB (-80..-20). */
  noiseFloorDb?: number;
  /** High-pass cutoff in Hz (20..400); false disables it. */
  highpassHz?: number | false;
  /** Replaces the preset's peaking EQ bands (max 8). */
  equalizer?: AudioEnhanceEqualizerBand[];
}

export type AudioEnhanceSetting = boolean | AudioEnhancePreset | AudioEnhanceTarget;

export interface RenderJobRequest {
  id: string;
  kind: RenderJobKind;
  state: RenderJobState;
  progress: number;
  /** ffmpeg log-tail used for UI troubleshooting. */
  stage?: string;
  error?: string;
  outputUrl?: string; // /api/files/<id>.mp4
  outputFormat: RenderOutputFormat;
  /** Assembly / transcode inputs (file ids or absolute in-DATA_DIR paths). */
  inputFiles?: Array<{ path: string; role: "video" | "audio" | "image" }>;
  transcodeOptions?: {
    crfLevel?: number;
    preset?: string;
    scaleWidth?: number;
    scaleHeight?: number;
    fps?: number;
    loudness?: LoudnessSetting;
    audioEnhance?: AudioEnhanceSetting;
  };
  /** Optional EBU R128 normalization for the final mux. */
  loudness?: LoudnessSetting;
  /** Optional local FFmpeg cleanup/EQ applied before loudness normalization. */
  audioEnhance?: AudioEnhanceSetting;
  videogenPlanId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Payload server accepts when the web editor pushes a finished export. */
export interface UploadExportPayload {
  filename: string;
  projectTitle?: string;
  /** multipart upload handles this automatically; included for API clients. */
  byteSize?: number;
}

/* ---------------- Assembly instructions (pure & JSON-serializable) --------------- */

export interface AssemblySegment {
  fileRef: string; // upload id or path within DATA_DIR
  startSec?: number;
  endSec?: number;
  /** Optional fade into the next segment (seconds). */
  fadeIn?: number;
  fadeOut?: number;
}

export interface AssemblyAudioTrack {
  fileRef: string;
  volume?: number; // 0..1
  delaySec?: number;
  loop?: boolean;
  /** Semantic role for mixing. BGM is auto-ducked under narration when present. */
  role?: "narration" | "bgm" | "sfx";
}

export interface AssemblySubtitleSpan {
  text: string;
  startSec: number;
  endSec: number;
}

export interface AssemblyRequest {
  segments: AssemblySegment[];
  audioTracks?: AssemblyAudioTrack[];
  subtitles?: AssemblySubtitleSpan[];
  width: number;
  height: number;
  fps: number;
  outputFormat: RenderOutputFormat;
  /** EBU R128 target for the final audio mix (preset name or `{targetLufs,truePeakDb}`). */
  loudness?: LoudnessSetting;
  /** Optional local FFmpeg cleanup/EQ (afftdn/highpass/equalizer) applied before loudness. */
  audioEnhance?: AudioEnhanceSetting;
}

export interface ComposeVideogenRequest {
  plan: VideogenPlan;
  adapterId?: string;
}

export function buildRenderJobRequest(args: {
  id: string;
  kind: RenderJobKind;
  videogenPlanId?: string;
  inputFiles?: RenderJobRequest["inputFiles"];
  transcodeOptions?: RenderJobRequest["transcodeOptions"];
}): RenderJobRequest {
  return {
    id: args.id,
    kind: args.kind,
    state: "queued",
    progress: 0,
    outputFormat: "mp4",
    ...(args.videogenPlanId ? { videogenPlanId: args.videogenPlanId } : {}),
    ...(args.inputFiles ? { inputFiles: args.inputFiles } : {}),
    ...(args.transcodeOptions ? { transcodeOptions: args.transcodeOptions } : {}),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}
