/**
 * Real-person video generation contracts: the plan (LLM output) and the clip
 * artifacts the compositor consumes. Shared by server pipeline and web UI.
 */

import type { SkillInput } from "./skills";

export interface VideogenInputField {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean" | "select";
  required?: boolean;
  default?: string | number | boolean;
  options?: Array<{ label: string; value: string }>;
  placeholder?: string;
}

export type VideogenInputValues = Record<string, string | number | boolean | undefined>;

/** Preset canvas formats (CapCut-like). */
export type VideogenAspectRatio = "16:9" | "9:16" | "1:1" | "4:5";

/** Corner placement for the small presenter window in PPT / digital-human layouts. */
export type VideogenPresenterPosition = "left-top" | "right-top" | "left-bottom" | "right-bottom";

/**
 * Presenter overlay for slide-style videos: the human stays in a small corner
 * card while the PPT background fills the rest of the frame.
 */
export interface VideogenPresenter {
  /** Which corner of the frame the presenter occupies. */
  position: VideogenPresenterPosition;
  /** Optional face/anchor image (upload URL, /api/files/... or absolute path). */
  faceImage?: string;
  /** Optional display label when no face image is supplied. */
  label?: string;
}

/** Ordered cut-down clip derived from a finished long video (short-video publishing). */
export interface VideogenClipRendition {
  index: number;
  title: string;
  url: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  aspectRatio: VideogenAspectRatio;
  width: number;
  height: number;
  /** True when the window is aligned to a scene boundary in the plan. */
  sceneAligned?: boolean;
}

/** 480p review cut → 720p publish rendition metadata. */
export interface VideogenUpscaleRendition {
  jobId: string;
  url: string;
  sourceUrl: string;
  resolution: 720;
  width: number;
  height: number;
  aspectRatio: VideogenAspectRatio;
  durationSec?: number;
  codec: "h264";
}

export type VideogenReviewStatus = "pending" | "approved" | "rejected";

export interface VideogenAvatar {
  /** Human-readable persona, e.g. "女主播-甜美". */
  id: string;
  label: string;
  /** Reference image URL/dir used by the local composer to build scene cards. */
  referenceImage?: string;
  /** Voice id handed to the TTS adapter. */
  voiceId?: string;
  source: "builtin" | "upload" | "adapter";
}

/**
 * A recurring character locked by an anchor portrait. Every shot containing
 * the character reuses the same appearance text and reference image so the
 * face, hair and costume never drift between clips.
 */
export interface VideogenCharacter {
  id: string;
  name: string;
  /** Fixed physical description reused verbatim in every prompt. */
  appearance: string;
  /** Prompt used to generate the anchor portrait. */
  anchorPrompt?: string;
  /** Absolute path or /api/files URL of the locked anchor image (server-set). */
  anchorImage?: string;
  /** Seed shared by the anchor and every shot containing this character. */
  seed?: number;
}

/** Normalized, model-ready prompts produced by the prompt director. */
export interface VideogenPromptPack {
  /** Expanded text-to-image prompt (character lock + continuity + film law). */
  image: string;
  /** Image-to-video motion prompt for the same shot. */
  video: string;
  /** Negative prompt shared by keyframe and video generation. */
  negative: string;
  seed?: number;
}


export interface VideogenShotSpec {
  shotSize?: "extreme-wide" | "wide" | "medium" | "close-up" | "extreme-close-up";
  cameraMove?: string;
  lighting?: string;
  mood?: string;
  pacing?: "slow" | "normal" | "fast";
  /** Optional reference image URL/path for identity/style locking. */
  referenceImage?: string;
  /** How the reference image is used: character identity lock or visual style lock. */
  referenceRole?: "character" | "style";
}

export interface VideogenScenePlan {
  index: number;
  /** Narration / spoken lines for this scene. */
  narration: string;
  /** On-screen subtitle text; defaults to narration when omitted. */
  subtitle?: string;
  /** Duration seconds requested (before audio probing refines it). */
  durationSec: number;
  /**
   * Visual prompt for this scene. For the local composer this is a prompt for
   * the image generator; remote adapters (wan/jimeng/higgsfield…) consume it
   * as the generation prompt directly.
   */
  visualPrompt: string;
  /** Optional id of a media asset to use verbatim (uploaded/reference image). */
  mediaAssetRef?: string;
  /** Camera motion for still-image segments. `dynamic` is the default: a
   * frame-driven push with a gentle drift, so no scene stays frozen. */
  motion?: "zoom-in" | "zoom-out" | "pan-left" | "pan-right" | "pan-up" | "pan-down" | "dynamic" | "static";
  /** Director's shot note: what moves on screen, how the camera moves, and how
   * the environment/light changes across the scene. Feeds the video model. */
  motionDescription?: string;
  /**
   * Ordered visual beats inside this shot (2–4 entries). Each beat becomes a
   * keyframe; the compositor cross-dissolves them under one continuous camera
   * move, so the scene changes inside itself instead of being a frozen slide.
   * Beats must describe progressive change of the SAME shot, never new scenes.
   */
  beats?: string[];
  /** True when this shot needs real generated footage rather than a still.
   * The slide-deck pipeline always sets this to false. */
  requiresVideo?: boolean;
  /**
   * Structured content for the code-rendered Apple-style slide. The renderer
   * draws the SVG itself from these fields — no image model is involved.
   * When missing, the renderer derives a title/bullets from subtitle and beats.
   */
  slide?: {
    title: string;
    bullets: string[];
    diagram?: "cards" | "steps" | "metrics" | "outline";
  };
  /** Optional narration emotion style (Azure express-as, e.g. "cheerful");
   * ignored by TTS adapters without style support. */
  emotion?: string;
  /** Character ids present in this shot (must exist in plan.characters). */
  characters?: string[];
  /** Normalized/expanded prompts produced by the prompt director. */
  promptPack?: VideogenPromptPack;
  /** Structured shot spec for controllability (all optional, backward compatible). */
  shotSpec?: VideogenShotSpec;
  /** Lock this scene to skip regeneration when re-running a job. */
  locked?: boolean;
  /** Per-scene seed override for reproducible regeneration. */
  seed?: number;
  /** Optional reference image for identity/style lock. */
  referenceImage?: string;
  /** Track role for digital-human orchestration: talking head, B-roll, or corner PiP. */
  shotRole?: "aroll" | "broll" | "pip";
}

export type VideogenResolution = 480 | 720 | 1080 | 2160;

export interface VideogenPlanOptions {
  title: string;
  aspectRatio: VideogenAspectRatio;
  fps: 24 | 30 | 60;
  /** 480 = 审片档（默认）；720 只由审核通过后的 upscale 阶段产出。 */
  resolution: VideogenResolution;
  /** Output language for subtitles/voice style hints. */
  language?: string;
  avatar?: VideogenAvatar;
  ttsVoiceId?: string;
  accentColorHex?: string;
  /** BGM track asset ref, optional. */
  bgmRef?: string;
  bgmVolume?: number; // 0..1
  /** Global seed for reproducible runs (scene seed overrides). */
  seed?: number;
  /** preview = faster/cheaper draft; final = full quality. */
  qualityMode?: "preview" | "final";
  /** Small corner presenter card rendered over every slide (PPT digital human). */
  presenter?: VideogenPresenter;
}

export interface VideogenPlan {
  options: VideogenPlanOptions;
  scenes: VideogenScenePlan[];
  /** Estimated from requested durations, refined by probe later. */
  estimatedDurationSec: number;
  /**
   * Film-wide continuity bible authored by the planner: era/place, palette and
   * colour temperature, lighting direction, lens language, material feel and
   * the fixed look of recurring subjects/props. Every scene and keyframe reuses
   * it so shots read as one continuous world instead of unrelated posters.
   */
  continuityBible?: string;
  /** Recurring characters locked by anchor portraits across every shot. */
  characters?: VideogenCharacter[];
}

/** Screenplay + shot list adapted from a source article. */
export interface VideogenScript {
  title: string;
  logline: string;
  synopsis: string;
  characters: VideogenCharacter[];
  scenes: VideogenScenePlan[];
}

export interface AdaptArticleArgs {
  article: string;
  title?: string;
  /** Target length of the finished film; used to budget scene count. */
  targetDurationSec?: number;
  /** Target narration length in characters (e.g. 3500 for a long-form explainer). */
  narrationChars?: number;
  /** Share of the total runtime occupied by speech, e.g. 0.88 (说话占 88%). */
  speechRatio?: number;
  /** Narration style profile label, e.g. "通用解说/图文 · 自然节奏". */
  narrationProfile?: string;
  sceneCount?: number;
  aspectRatio?: VideogenAspectRatio;
  styleHint?: string;
  language?: string;
  /** Creative skills to follow while writing the screenplay/shot list. */
  skills?: SkillInput[];
  /**
   * Ordered key images supplied by the user (absolute paths or /api/files URLs).
   * `auto` uses them verbatim as scene keyframes when there is one per scene,
   * otherwise as identity/style references for the image model.
   */
  keyImages?: string[];
  /**
   * `auto` (default), `keyframe` (逐镜关键帧), `reference` (通用参考),
   * `character` (数字人/主角形象参考), `style` (画面风格/精致度参考).
   */
  keyImageMode?: "auto" | "keyframe" | "reference" | "character" | "style";
}

export interface VideogenScriptResult {
  script: VideogenScript;
  plan: VideogenPlan;
}


/** Artifact produced by a videogen adapter for one scene. */
export interface VideogenClip {
  sceneIndex: number;
  /** Absolute path of the scene's primary video/image media. */
  mediaPath: string;
  kind: "video" | "image";
  durationSec: number;
  /** Optional per-scene narration audio path (local composer overlays BGM). */
  audioPath?: string;
  subtitle?: string;
  /** True when the scene media is a locally generated placeholder card. */
  placeholder?: boolean;
  /**
   * Ordered keyframe stills for this scene (start → end). When present the
   * compositor builds one continuous shot by cross-dissolving the frames under
   * a single camera move, instead of holding a single still.
   */
  frames?: string[];
  kind_meta?: Record<string, unknown>;
}

/* --------------------------- Plan generation (LLM) --------------------------- */

/** Tool the server exposes to the LLM: propose a storyboard. */
export interface GenerateVideogenPlanArgs {
  brief: string;
  sceneCount: number;
  aspectRatio?: VideogenAspectRatio;
  styleHint?: string;
  language?: string;
}

/* ------------------------------- Job protocol ------------------------------- */

/** Result of the automatic video quality self-check that runs after render. */
export interface VideoEvalReport {
  score: number;
  passed: boolean;
  grade: "excellent" | "good" | "fair" | "poor";
  metrics: {
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    frameCount: number;
    bitrateKbps: number;
    freezeRatio: number;
    blackRatio: number;
    motionScore: number;
  };
  issues: string[];
  suggestions: string[];
  /** Optional multimodal LLM review (enabled with VIDEO_EVAL_VISION). */
  vision?: {
    visualQuality: number;
    watchability: number;
    dynamism: number;
    sync: number;
    overall: number;
    notes: string;
    /** Per-scene content/continuity review derived from scene-window frames + script context. */
    sceneReviews?: Array<{
      index: number;
      timeSec: number;
      contentMatch: number;
      visualQuality: number;
      continuity: number;
      issues: string[];
      suggestion?: string;
    }>;
  };
  /** Per-scene or pipeline checks (duration/audio sync/consistency hints). */
  checks?: Array<{ name: string; passed: boolean; detail?: string }>;
  /** Integrated loudness of the finished mix (EBU R128), when it has audio. */
  loudness?: {
    integratedLufs: number;
    truePeakDb: number;
    lra: number;
    suggestedGainDb: number;
    targetLufs: number;
    withinTarget: boolean;
  };
  /** Local audio signal diagnostics (astats + spectrogram), when it has audio. */
  audio?: {
    noiseFloorDb?: number;
    rmsLevelDb?: number;
    peakLevelDb?: number;
    spectrumPath?: string;
    spectrumUrl?: string;
  };
  /** Merged "Look" scan (contact sheet + temporal defects), shared with POST /api/render/look. */
  look?: {
    /** Absolute path to the generated contact sheet on the server. */
    sheetPath?: string;
    /** URL under /api/files/ when the sheet lives under DATA_DIR. */
    sheetUrl?: string;
    /** Sampled frame times (seconds) used for the contact sheet. */
    frameTimes: number[];
    issues: Array<{
      code: "white-flash" | "duplicate-frames" | "long-still" | "black-frames" | "plan-structure" | "loudness";
      severity: "warning" | "error";
      message: string;
      startSec?: number;
      endSec?: number;
    }>;
    checks: Array<{ name: string; passed: boolean; detail?: string }>;
  };
  createdAt: string;
}

export type VideogenJobState =
  | "draft"
  | "queued"
  | "running"
  | "awaiting_scene_review"
  | "done"
  | "failed"
  | "cancelled";

/** Per-scene generation state is separate from the human approval gate. */
export interface VideogenSceneReviewEvent {
  status: VideogenReviewStatus;
  fingerprint: string;
  reviewedAt: string;
  notes?: string;
}

export interface VideogenSceneTakeArchive {
  fingerprint: string;
  archivedAt: string;
  previewUrl?: string;
  previewKind?: "video" | "image";
}

export interface VideogenSceneStatus {
  /** Position in the current plan; scene.index is the checkpoint key. */
  index: number;
  state: "pending" | "running" | "done" | "failed" | "locked";
  message?: string;
  reviewStatus?: VideogenReviewStatus;
  reviewNotes?: string;
  reviewedAt?: string;
  reviewEvents?: VideogenSceneReviewEvent[];
  /** Previous immutable takes copied aside before a scene is regenerated. */
  archivedTakes?: VideogenSceneTakeArchive[];
  /** Fingerprint of the currently generated clip. */
  clipFingerprint?: string;
  /** Fingerprint this human review approved/rejected. */
  reviewFingerprint?: string;
  /** Safe /api/files URL, emitted only for media inside this job's output dir. */
  previewUrl?: string;
  previewKind?: "video" | "image";
}

export interface VideogenJobDTO {
  id: string;
  state: VideogenJobState;
  progress: number; // 0..1
  stage?: string;
  error?: string;
  /** Final rendered file, absolute URL (/api/files/...) when done (480p review cut). */
  videoUrl?: string;
  /** 480p 审片成片 URL（审核对象；通过后才允许生成 720p 发布版）。 */
  reviewCutUrl?: string;
  /** 人工审核状态；默认 pending。 */
  reviewStatus?: VideogenReviewStatus;
  reviewNotes?: string;
  reviewedAt?: string;
  /** 审核通过后生成的 720p 发布版 URL。 */
  publishVideoUrl?: string;
  publishRendition?: VideogenUpscaleRendition;
  durationSec?: number;
  plan: VideogenPlan;
  adapterId?: string;
  /** 创建该任务的 Web 项目 id（agent 工具创建的任务可为空） */
  projectId?: string;
  /** Non-fatal notices, e.g. placeholder cards or offline test narration. */
  warnings?: string[];
  /** Automatic post-generation quality self-check (video eval). */
  eval?: VideoEvalReport;
  /** Per-scene runtime + independent human approval status. */
  sceneStatus?: VideogenSceneStatus[];
  createdAt: string;
  updatedAt: string;
}
