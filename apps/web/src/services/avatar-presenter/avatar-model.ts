/**
 * Face-driven cartoon presenter model.
 *
 * The camera feed never leaves the browser: MediaPipe Face Landmarker reads
 * blendshapes locally, these helpers translate them into a small, stable set
 * of drawing parameters, and the canvas avatar is what gets recorded.
 */

export type AvatarStyleId = "anchor-f" | "anchor-m" | "creator-f";

export interface AvatarStyle {
  id: AvatarStyleId;
  label: string;
  skin: string;
  skinShade: string;
  blush: string;
  hair: string;
  hairShade: string;
  hairStyle: "bob" | "short" | "long";
  shirt: string;
  shirtShade: string;
  inner: string;
  bgTop: string;
  bgBottom: string;
  accent: string;
}

export const AVATAR_STYLES: readonly AvatarStyle[] = [
  {
    id: "anchor-f",
    label: "纪实女主播",
    skin: "#F0C9A8",
    skinShade: "#D9A886",
    blush: "#E79A8E",
    hair: "#2E2220",
    hairShade: "#1C1514",
    hairStyle: "bob",
    shirt: "#24313D",
    shirtShade: "#18222B",
    inner: "#EDE7DC",
    bgTop: "#27313A",
    bgBottom: "#10161B",
    accent: "#E0B062",
  },
  {
    id: "anchor-m",
    label: "科技男主播",
    skin: "#E2B48C",
    skinShade: "#C2916C",
    blush: "#D08A78",
    hair: "#241D1A",
    hairShade: "#151110",
    hairStyle: "short",
    shirt: "#1F2A33",
    shirtShade: "#151D24",
    inner: "#DCE3E8",
    bgTop: "#1E2A33",
    bgBottom: "#0C1216",
    accent: "#79C7D6",
  },
  {
    id: "creator-f",
    label: "亲和博主",
    skin: "#F3CDAE",
    skinShade: "#DCA98B",
    blush: "#EB9C93",
    hair: "#4A3128",
    hairShade: "#33211B",
    hairStyle: "long",
    shirt: "#5A3E4C",
    shirtShade: "#412B36",
    inner: "#F2E9E1",
    bgTop: "#3A2C35",
    bgBottom: "#161015",
    accent: "#E8A87C",
  },
];

export interface BlendshapeCategory {
  categoryName: string;
  score: number;
}

export interface FaceSignals {
  /** 0 = closed, 1 = wide open. */
  jawOpen: number;
  /** 0 = neutral, 1 = broad smile. */
  smile: number;
  /** -1 = frown, 1 = raised brows. */
  browRaise: number;
  /** 0 = open, 1 = fully closed. */
  blinkLeft: number;
  blinkRight: number;
  /** Rounded "O" mouth shape. */
  mouthPucker: number;
  /** Yaw -1 (left) .. 1 (right). */
  yaw: number;
  /** Pitch -1 (down) .. 1 (up). */
  pitch: number;
  /** Roll -1 .. 1 (radians normalised). */
  roll: number;
  /** Head translation -1 .. 1. */
  headX: number;
  headY: number;
}

export const NEUTRAL_FACE: FaceSignals = {
  jawOpen: 0,
  smile: 0,
  browRaise: 0,
  blinkLeft: 0,
  blinkRight: 0,
  mouthPucker: 0,
  yaw: 0,
  pitch: 0,
  roll: 0,
  headX: 0,
  headY: 0,
};

export const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

function score(categories: readonly BlendshapeCategory[], name: string): number {
  const found = categories.find((entry) => entry.categoryName === name);
  return found ? clamp01(found.score) : 0;
}

/** MediaPipe ARKit blendshapes → presenter parameters. */
export function mapBlendshapes(categories: readonly BlendshapeCategory[]): FaceSignals {
  const smile = clamp01((score(categories, "mouthSmileLeft") + score(categories, "mouthSmileRight")) / 2 * 1.25);
  const browRaw = Math.max(
    score(categories, "browInnerUp"),
    score(categories, "browOuterUpLeft"),
    score(categories, "browOuterUpRight"),
  );
  const frown = Math.max(score(categories, "browDownLeft"), score(categories, "browDownRight"));
  return {
    jawOpen: clamp01(score(categories, "jawOpen") * 1.35),
    smile,
    browRaise: clamp(browRaw * 1.4 - frown * 0.8, -1, 1),
    blinkLeft: clamp01(score(categories, "eyeBlinkLeft") * 1.15),
    blinkRight: clamp01(score(categories, "eyeBlinkRight") * 1.15),
    mouthPucker: clamp01(Math.max(score(categories, "mouthPucker"), score(categories, "mouthFunnel"))),
    ...NEUTRAL_HEAD,
  };
}

const NEUTRAL_HEAD = { yaw: 0, pitch: 0, roll: 0, headX: 0, headY: 0 };

export interface FaceLandmarkPoint {
  x: number;
  y: number;
}

/** Landmark indices from the MediaPipe canonical face mesh. */
export const FACE_LANDMARKS = {
  leftEyeOuter: 33,
  rightEyeOuter: 263,
  noseTip: 1,
  chin: 152,
} as const;

/** Derive head pose from a few stable landmarks, so the avatar turns and
 *  tilts with the presenter without needing a full 3-D rig. */
export function landmarksToHeadPose(
  landmarks: readonly FaceLandmarkPoint[],
): Pick<FaceSignals, "yaw" | "pitch" | "roll" | "headX" | "headY"> {
  const left = landmarks[FACE_LANDMARKS.leftEyeOuter];
  const right = landmarks[FACE_LANDMARKS.rightEyeOuter];
  const nose = landmarks[FACE_LANDMARKS.noseTip];
  const chin = landmarks[FACE_LANDMARKS.chin];
  if (!left || !right || !nose || !chin) return NEUTRAL_HEAD;
  const eyeMid = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
  const eyeDistance = Math.max(0.02, Math.hypot(right.x - left.x, right.y - left.y));
  const chinDistance = Math.max(0.02, chin.y - eyeMid.y);
  const roll = Math.atan2(right.y - left.y, right.x - left.x) * 1.6;
  return {
    yaw: clamp((nose.x - eyeMid.x) / eyeDistance * 1.6, -1, 1),
    pitch: clamp(((nose.y - eyeMid.y) / chinDistance - 0.55) * 3, -1, 1),
    roll: clamp(roll, -1, 1),
    headX: clamp((nose.x - 0.5) * 2.4, -1, 1),
    headY: clamp((nose.y - 0.52) * 2.4, -1, 1),
  };
}

/** Audio-driven lip sync + idle blink, used when the face model is unavailable
 *  or the presenter turns away from the camera. */
export function audioDrivenFace(level: number, timeMs: number): FaceSignals {
  const blinkPhase = timeMs % 4600;
  const blink = blinkPhase > 250 && blinkPhase < 360 ? 1 : 0;
  const sway = Math.sin(timeMs / 2400);
  return {
    ...NEUTRAL_FACE,
    jawOpen: clamp01(level * 2.8),
    smile: 0.18,
    browRaise: 0.05,
    blinkLeft: blink,
    blinkRight: blink,
    yaw: sway * 0.06,
    headX: sway * 0.05,
  };
}

/** Never let a tracking drop freeze the avatar: blend toward a calm idle. */
export function blendFace(target: FaceSignals, idle: FaceSignals, confidence: number): FaceSignals {
  const t = clamp01(confidence);
  const mix = (a: number, b: number) => a * t + b * (1 - t);
  return {
    jawOpen: mix(target.jawOpen, idle.jawOpen),
    smile: mix(target.smile, idle.smile),
    browRaise: mix(target.browRaise, idle.browRaise),
    blinkLeft: mix(target.blinkLeft, idle.blinkLeft),
    blinkRight: mix(target.blinkRight, idle.blinkRight),
    mouthPucker: mix(target.mouthPucker, idle.mouthPucker),
    yaw: mix(target.yaw, idle.yaw),
    pitch: mix(target.pitch, idle.pitch),
    roll: mix(target.roll, idle.roll),
    headX: mix(target.headX, idle.headX),
    headY: mix(target.headY, idle.headY),
  };
}

export function smoothFace(previous: FaceSignals | null, next: FaceSignals, factor = 0.35): FaceSignals {
  if (!previous) return next;
  const mix = (a: number, b: number) => a + (b - a) * clamp01(factor);
  return {
    jawOpen: mix(previous.jawOpen, next.jawOpen),
    smile: mix(previous.smile, next.smile),
    browRaise: mix(previous.browRaise, next.browRaise),
    blinkLeft: mix(previous.blinkLeft, next.blinkLeft),
    blinkRight: mix(previous.blinkRight, next.blinkRight),
    mouthPucker: mix(previous.mouthPucker, next.mouthPucker),
    yaw: mix(previous.yaw, next.yaw),
    pitch: mix(previous.pitch, next.pitch),
    roll: mix(previous.roll, next.roll),
    headX: mix(previous.headX, next.headX),
    headY: mix(previous.headY, next.headY),
  };
}
