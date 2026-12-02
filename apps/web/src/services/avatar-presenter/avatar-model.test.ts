import { describe, expect, it } from "vitest";
import {
  audioDrivenFace,
  blendFace,
  landmarksToHeadPose,
  mapBlendshapes,
  NEUTRAL_FACE,
  smoothFace,
} from "./avatar-model";

const categories = (scores: Record<string, number>) =>
  Object.entries(scores).map(([categoryName, score]) => ({ categoryName, score }));

/** Build the sparse landmark array MediaPipe returns (indices 0..467). */
const mesh = (points: Record<number, { x: number; y: number }>) => {
  const landmarks = Array.from({ length: 468 }, () => ({ x: 0.5, y: 0.5 }));
  for (const [index, point] of Object.entries(points)) landmarks[Number(index)] = point;
  return landmarks;
};

describe("avatar blendshape mapping", () => {
  it("maps smile, jaw, brows and blinks from MediaPipe names", () => {
    const face = mapBlendshapes(categories({
      mouthSmileLeft: 0.8,
      mouthSmileRight: 0.8,
      jawOpen: 0.5,
      browInnerUp: 0.4,
      eyeBlinkLeft: 0.9,
      eyeBlinkRight: 0.1,
    }));
    expect(face.smile).toBeCloseTo(1, 1);
    expect(face.jawOpen).toBeCloseTo(0.675, 2);
    expect(face.browRaise).toBeGreaterThan(0.4);
    expect(face.blinkLeft).toBeGreaterThan(0.9);
    expect(face.blinkRight).toBeCloseTo(0.115, 2);
  });

  it("keeps a frown from raising the brows", () => {
    const face = mapBlendshapes(categories({ browDownLeft: 0.9, browDownRight: 0.9 }));
    expect(face.browRaise).toBeLessThan(0);
  });

  it("derives yaw and roll from landmarks", () => {
    const neutral = landmarksToHeadPose(mesh({
      33: { x: 0.4, y: 0.4 },
      263: { x: 0.6, y: 0.4 },
      1: { x: 0.5, y: 0.5 },
      152: { x: 0.5, y: 0.72 },
    }));
    expect(neutral.yaw).toBeCloseTo(0, 5);
    const lookingRight = landmarksToHeadPose(mesh({
      33: { x: 0.4, y: 0.4 },
      263: { x: 0.6, y: 0.4 },
      1: { x: 0.58, y: 0.5 },
      152: { x: 0.5, y: 0.72 },
    }));
    expect(lookingRight.yaw).toBeGreaterThan(0.3);
    expect(lookingRight.headX).toBeGreaterThan(0.1);
    const tilted = landmarksToHeadPose(mesh({
      33: { x: 0.4, y: 0.44 },
      263: { x: 0.6, y: 0.4 },
      1: { x: 0.5, y: 0.5 },
      152: { x: 0.5, y: 0.72 },
    }));
    expect(tilted.roll).toBeLessThan(0);
  });
});

describe("avatar idle + smoothing", () => {
  it("drives an open mouth from the voice level and blinks periodically", () => {
    const loud = audioDrivenFace(0.9, 1000);
    expect(loud.jawOpen).toBeGreaterThan(0.9);
    expect(loud.blinkLeft).toBe(0);
    const blink = audioDrivenFace(0, 300);
    expect(blink.blinkLeft).toBe(1);
  });

  it("blends toward idle when tracking confidence drops", () => {
    const tracked = { ...NEUTRAL_FACE, jawOpen: 1, yaw: 0.9 };
    const idle = { ...NEUTRAL_FACE, jawOpen: 0.1, yaw: 0 };
    const lost = blendFace(tracked, idle, 0);
    expect(lost.jawOpen).toBeCloseTo(0.1, 5);
    expect(lost.yaw).toBeCloseTo(0, 5);
    const half = blendFace(tracked, idle, 0.5);
    expect(half.jawOpen).toBeCloseTo(0.55, 5);
  });

  it("smooths fast changes without leaving the valid range", () => {
    const next = smoothFace({ ...NEUTRAL_FACE }, { ...NEUTRAL_FACE, jawOpen: 1 }, 0.4);
    expect(next.jawOpen).toBeCloseTo(0.4, 5);
    const held = smoothFace(next, next, 0.4);
    expect(held.jawOpen).toBeCloseTo(0.4, 5);
  });
});
