/**
 * Deterministic frame sampling contract.
 *
 * `sampleFrame(project, timeSec)` is a pure function: no canvas, DOM, worker or
 * global engine state. Preview and export paths use the same helpers so they
 * cannot disagree about transforms, keyframes, text animation or transition
 * windows. Features outside the minimal contract are still returned in
 * best-effort form but explicitly listed in `unsupported` instead of being
 * silently approximated as if supported.
 */
import type { Project } from "../types/project";
import type { Clip, Effect, Keyframe, Track, Transform, Transition } from "../types/timeline";
import type { TextClip, TextStyle } from "../text/types";
import { AnimationEngine } from "./animation-engine";
import { TextAnimationEngine } from "../text/text-animation";

const animationEngine = new AnimationEngine();
const textAnimationEngine = new TextAnimationEngine();

export const FRAME_SAMPLE_CONTRACT_VERSION = 1;

export interface SampledEffect {
  id: string;
  type: string;
  enabled: boolean;
  params: Record<string, unknown>;
}

export interface SampledClip {
  id: string;
  trackId: string;
  trackType: Track["type"];
  mediaId: string;
  startTime: number;
  duration: number;
  localTime: number;
  sourceTime: number;
  transform: Transform;
  opacity: number;
  effects: SampledEffect[];
  blendMode?: string;
  blendOpacity?: number;
  visible: boolean;
}

export interface SampledTextClip {
  id: string;
  trackId: string;
  localTime: number;
  transform: Transform;
  opacity: number;
  visibleText: string;
  style: TextStyle;
  effects: SampledEffect[];
  visible: boolean;
}

export interface SampledTransition {
  id: string;
  trackId: string;
  type: string;
  clipAId: string;
  clipBId?: string;
  edge: "in" | "out";
  startSec: number;
  endSec: number;
  progress: number;
  params: Record<string, unknown>;
}

export interface FrameSample {
  contractVersion: number;
  timeSec: number;
  frameIndex: number;
  width: number;
  height: number;
  fps: number;
  clips: SampledClip[];
  textClips: SampledTextClip[];
  transitions: SampledTransition[];
  /** Stable, sorted list of `feature:target` markers not covered by the contract. */
  unsupported: string[];
  deterministic: true;
}

const TRANSFORM_KEYFRAME_PROPS = new Set([
  "position.x",
  "position.y",
  "scale.x",
  "scale.y",
  "rotation",
  "opacity",
]);
const KEYFRAME_EFFECT_MAP: ReadonlyArray<{
  keyframeProp: string;
  effectType: string;
  paramKey: string;
}> = [
  { keyframeProp: "effect.brightness", effectType: "brightness", paramKey: "value" },
  { keyframeProp: "effect.contrast", effectType: "contrast", paramKey: "value" },
  { keyframeProp: "effect.saturation", effectType: "saturation", paramKey: "value" },
  { keyframeProp: "effect.blur", effectType: "blur", paramKey: "radius" },
];
const BASIC_EFFECT_TYPES = new Set(["brightness", "contrast", "saturation", "blur", "hue"]);
const SUPPORTED_TEXT_KEYFRAME_PROPS = new Set(TRANSFORM_KEYFRAME_PROPS);

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Pure keyframe-interpolated transform (preview/export shared helper). */
export function sampleClipTransform(
  base: Transform,
  keyframes: readonly Keyframe[] | undefined,
  localTime: number,
): Transform {
  if (!keyframes || keyframes.length === 0) return base;
  let opacity = base.opacity;
  let positionX = base.position.x;
  let positionY = base.position.y;
  let scaleX = base.scale.x;
  let scaleY = base.scale.y;
  let rotation = base.rotation;

  const read = (property: string): number | undefined => {
    const relevant = keyframes.filter((kf) => kf.property === property);
    if (relevant.length === 0) return undefined;
    const result = animationEngine.getValueAtTime(relevant as Keyframe[], localTime);
    return typeof result.value === "number" ? result.value : undefined;
  };
  const value = read("opacity");
  if (value !== undefined) opacity = value;
  const px = read("position.x");
  if (px !== undefined) positionX = px;
  const py = read("position.y");
  if (py !== undefined) positionY = py;
  const sx = read("scale.x");
  if (sx !== undefined) scaleX = sx;
  const sy = read("scale.y");
  if (sy !== undefined) scaleY = sy;
  const rot = read("rotation");
  if (rot !== undefined) rotation = rot;

  return {
    position: { x: positionX, y: positionY },
    scale: { x: scaleX, y: scaleY },
    rotation,
    opacity,
    anchor: base.anchor,
    ...(base.borderRadius !== undefined ? { borderRadius: base.borderRadius } : {}),
    ...(base.fitMode !== undefined ? { fitMode: base.fitMode } : {}),
    ...(base.crop !== undefined ? { crop: base.crop } : {}),
    ...(base.rotate3d !== undefined ? { rotate3d: base.rotate3d } : {}),
    ...(base.perspective !== undefined ? { perspective: base.perspective } : {}),
    ...(base.transformStyle !== undefined ? { transformStyle: base.transformStyle } : {}),
  };
}

/** Pure keyframe-animated effects (preview/export shared helper). */
export function sampleClipEffects(
  clip: Pick<Clip, "id" | "effects" | "keyframes">,
  localTime: number,
): Effect[] {
  const baseEffects = clip.effects || [];
  const keyframes = clip.keyframes || [];
  if (keyframes.length === 0) return baseEffects;

  const animatedByType = new Map<string, { paramKey: string; value: number }>();
  for (const mapping of KEYFRAME_EFFECT_MAP) {
    const relevant = keyframes.filter((kf) => kf.property === mapping.keyframeProp);
    if (relevant.length === 0) continue;
    const result = animationEngine.getValueAtTime(relevant, localTime);
    if (typeof result.value === "number") {
      animatedByType.set(mapping.effectType, { paramKey: mapping.paramKey, value: result.value });
    }
  }
  if (animatedByType.size === 0) return baseEffects;

  const seen = new Set<string>();
  const patched = baseEffects.map((effect) => {
    const animated = animatedByType.get(effect.type);
    if (!animated) return effect;
    seen.add(effect.type);
    return { ...effect, params: { ...effect.params, [animated.paramKey]: animated.value } };
  });
  for (const [effectType, animated] of [...animatedByType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (seen.has(effectType)) continue;
    patched.push({
      id: `kf-synth-${clip.id}-${effectType}`,
      type: effectType as Effect["type"],
      enabled: true,
      params: { [animated.paramKey]: animated.value },
    } as Effect);
  }
  return patched;
}

/**
 * Pure source-time mapping from clip-local playback time.
 * Handles constant `clip.speed` and `clip.reversed`; variable speed curves and
 * freeze frames are reported as unsupported by `sampleFrame`.
 */
export function sampleClipSourceTime(clip: Pick<Clip, "inPoint" | "outPoint" | "speed" | "reversed">, localTime: number): number {
  const speed = clip.speed ?? 1;
  const originalDuration = Math.max(0, clip.outPoint - clip.inPoint);
  let sourceOffset = clamp01(Number.isFinite(localTime) ? localTime : 0) * speed;
  const mapped = clip.reversed ? Math.max(0, originalDuration - sourceOffset) : sourceOffset;
  return clip.inPoint + Math.max(0, Math.min(originalDuration, mapped));
}

/** Same transition window formula as TransitionEngine, kept pure for Node/tests. */
export function sampleTransitionWindow(transition: Pick<Transition, "duration" | "edge" | "clipBId">, clipA: Pick<Clip, "startTime" | "duration">): { startSec: number; endSec: number } {
  const duration = Math.max(0, transition.duration);
  const clipStart = clipA.startTime;
  const clipEnd = clipA.startTime + clipA.duration;
  if (transition.edge === "in") {
    return { startSec: clipStart, endSec: Math.min(clipEnd, clipStart + duration) };
  }
  if (transition.edge === "out" || !transition.clipBId) {
    return { startSec: Math.max(clipStart, clipEnd - duration), endSec: clipEnd };
  }
  const start = clipEnd - duration / 2;
  return { startSec: start, endSec: start + duration };
}

function sampleTrackTransitions(track: Track, time: number): SampledTransition[] {
  const result: SampledTransition[] = [];
  for (const transition of track.transitions || []) {
    const clipA = track.clips.find((clip) => clip.id === transition.clipAId);
    const clipB = transition.clipBId ? track.clips.find((clip) => clip.id === transition.clipBId) : undefined;
    if (!clipA || (transition.clipBId && !clipB)) continue;
    const window = sampleTransitionWindow(transition, clipA);
    if (time < window.startSec || time > window.endSec) continue;
    const duration = Math.max(0.000001, window.endSec - window.startSec);
    const progress = clamp01((time - window.startSec) / duration);
    if (clipB && progress > 0 && progress < 1) {
      // Transition rendering is preview/export implemented for all built-in
      // types; the sample only records the cross-fade state.
    }
    result.push({
      id: transition.id,
      trackId: track.id,
      type: transition.type,
      clipAId: transition.clipAId,
      ...(transition.clipBId ? { clipBId: transition.clipBId } : {}),
      edge: transition.edge ?? (transition.clipBId ? "in" : "out"),
      startSec: window.startSec,
      endSec: window.endSec,
      progress,
      params: transition.params ?? {},
    });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

function collectClipUnsupported(clip: Clip, unsupported: Set<string>): void {
  const target = `clip:${clip.id}`;
  if (clip.speedKeyframes && clip.speedKeyframes.length > 0) unsupported.add(`${target}:speedKeyframes`);
  if (clip.freezeFrames && clip.freezeFrames.length > 0) unsupported.add(`${target}:freezeFrames`);
  if (clip.smoothSlowMo) unsupported.add(`${target}:smoothSlowMo`);
  if (clip.emphasisAnimation) unsupported.add(`${target}:emphasisAnimation`);
  if (clip.chromaKey?.enabled) unsupported.add(`${target}:chromaKey`);
  if (clip.stabilization?.enabled) unsupported.add(`${target}:stabilization`);
  if (clip.colorGrading) unsupported.add(`${target}:colorGrading`);
  if (clip.blendMode && clip.blendMode !== "normal") unsupported.add(`${target}:blendMode:${clip.blendMode}`);
  if (clip.transform.rotate3d || clip.transform.perspective !== undefined || clip.transform.transformStyle) {
    unsupported.add(`${target}:transform3d`);
  }
  if (clip.transform.crop) unsupported.add(`${target}:transform.crop`);
  if (clip.transform.borderRadius !== undefined && clip.transform.borderRadius > 0) {
    unsupported.add(`${target}:transform.borderRadius`);
  }
  for (const keyframe of clip.keyframes || []) {
    const supported = TRANSFORM_KEYFRAME_PROPS.has(keyframe.property) ||
      KEYFRAME_EFFECT_MAP.some((mapping) => mapping.keyframeProp === keyframe.property);
    if (!supported) unsupported.add(`${target}:keyframe.${keyframe.property}`);
  }
  for (const effect of clip.effects || []) {
    if (effect.enabled && !BASIC_EFFECT_TYPES.has(effect.type)) {
      unsupported.add(`${target}:effect.${effect.type}`);
    }
  }
  if (clip.audioEffects && clip.audioEffects.length > 0) {
    // Sample is visual-only; audio effects are evaluated by the audio mixer.
  }
}

function sampleEffectList(effects: Effect[] | undefined): SampledEffect[] {
  return (effects || [])
    .filter((effect) => effect.enabled)
    .map((effect) => ({
      id: effect.id,
      type: effect.type,
      enabled: effect.enabled,
      params: { ...effect.params },
    }));
}

/** Pure deterministic frame sample for a whole project at absolute time. */
export function sampleFrame(
  project: Pick<Project, "settings" | "timeline"> & { textClips?: readonly TextClip[] },
  timeSec: number,
): FrameSample {
  const rawTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
  const fps = project.settings.frameRate > 0 ? project.settings.frameRate : 30;
  const width = project.settings.width;
  const height = project.settings.height;
  const safeTime = Math.min(rawTime, Math.max(0, project.timeline.duration));
  const clips: SampledClip[] = [];
  const textClips: SampledTextClip[] = [];
  const transitions: SampledTransition[] = [];
  const unsupported = new Set<string>();

  for (const track of project.timeline.tracks || []) {
    for (const clip of track.clips || []) {
      if (safeTime < clip.startTime || safeTime >= clip.startTime + clip.duration) continue;
      const localTime = safeTime - clip.startTime;
      const transform = sampleClipTransform(clip.transform, clip.keyframes, localTime);
      const effects = sampleClipEffects(clip, localTime);
      collectClipUnsupported(clip, unsupported);
      clips.push({
        id: clip.id,
        trackId: track.id,
        trackType: track.type,
        mediaId: clip.mediaId,
        startTime: clip.startTime,
        duration: clip.duration,
        localTime,
        sourceTime: sampleClipSourceTime(clip, localTime),
        transform,
        opacity: transform.opacity,
        effects: sampleEffectList(effects),
        ...(clip.blendMode ? { blendMode: clip.blendMode } : {}),
        ...(clip.blendOpacity !== undefined ? { blendOpacity: clip.blendOpacity } : {}),
        visible: !track.hidden,
      });
    }
    transitions.push(...sampleTrackTransitions(track, safeTime));
  }

  const textTracks = new Map((project.timeline.tracks || []).map((track) => [track.id, track]));
  for (const textClip of project.textClips || []) {
    if (safeTime < textClip.startTime || safeTime >= textClip.startTime + textClip.duration) continue;
    const localTime = safeTime - textClip.startTime;
    const state = textAnimationEngine.getAnimatedState(textClip as TextClip, localTime);
    const target = `text:${textClip.id}`;
    if (textClip.text3d?.enabled) unsupported.add(`${target}:text3d`);
    if (textClip.style.shader) unsupported.add(`${target}:shader`);
    if (textClip.behindSubject) unsupported.add(`${target}:behindSubject`);
    if (textClip.emphasisAnimation) unsupported.add(`${target}:emphasisAnimation`);
    if (textClip.blendMode && textClip.blendMode !== "normal") unsupported.add(`${target}:blendMode:${textClip.blendMode}`);
    for (const keyframe of textClip.keyframes || []) {
      if (!SUPPORTED_TEXT_KEYFRAME_PROPS.has(keyframe.property)) {
        unsupported.add(`${target}:keyframe.${keyframe.property}`);
      }
    }
    if (textClip.effects && textClip.effects.length > 0) {
      for (const effect of textClip.effects) {
        if (effect.enabled && !BASIC_EFFECT_TYPES.has(effect.type)) unsupported.add(`${target}:effect.${effect.type}`);
      }
    }
    const track = textTracks.get(textClip.trackId);
    textClips.push({
      id: textClip.id,
      trackId: textClip.trackId,
      localTime,
      transform: state.transform,
      opacity: state.opacity,
      visibleText: state.visibleText,
      style: state.style,
      effects: sampleEffectList(textClip.effects),
      visible: track ? !track.hidden : true,
    });
  }

  clips.sort((a, b) => a.trackId.localeCompare(b.trackId) || a.startTime - b.startTime || a.id.localeCompare(b.id));
  textClips.sort((a, b) => a.trackId.localeCompare(b.trackId) || a.id.localeCompare(b.id));
  transitions.sort((a, b) => a.trackId.localeCompare(b.trackId) || a.startSec - b.startSec || a.id.localeCompare(b.id));

  return {
    contractVersion: FRAME_SAMPLE_CONTRACT_VERSION,
    timeSec: safeTime,
    frameIndex: Math.round(safeTime * fps),
    width,
    height,
    fps,
    clips,
    textClips,
    transitions,
    unsupported: [...unsupported].sort(),
    deterministic: true,
  };
}
