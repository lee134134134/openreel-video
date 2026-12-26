import { describe, expect, it } from "vitest";
import {
  PAGESHOT_BRIDGE_GLOBAL,
  PageShotValidationError,
  createPageShotBridge,
  evaluatePageShot,
  installPageShotBridge,
  samplePageShotFrameTimes,
  serializePageShotFrame,
  validatePageShotScene,
  type PageShotScene,
} from "./pageshot";

function scene(): PageShotScene {
  return {
    id: "unit-demo",
    duration: 10,
    fps: 24,
    width: 1280,
    height: 720,
    variables: { label: "default", accent: "#38bdf8" },
    keyframes: [
      { at: 0, state: { x: 0, opacity: 0, title: "Hello" } },
      { at: 2, state: { x: 100, opacity: 1, title: "World" }, ease: "linear" },
      { at: 4, state: { x: 300, opacity: 1, title: "Hold" }, ease: "step" },
      { at: 6, state: { x: 500, opacity: 0.5, title: "End" } },
    ],
  };
}

describe("PageShot deterministic evaluation", () => {
  it("validates scene dimensions, keyframe ordering and required fields", () => {
    expect(() => validatePageShotScene(scene())).not.toThrow();
    expect(() => validatePageShotScene({ ...scene(), fps: 0 })).toThrow(PageShotValidationError);
    expect(() => validatePageShotScene({ ...scene(), duration: Number.NaN })).toThrow(PageShotValidationError);
    expect(() => validatePageShotScene({ ...scene(), width: 12.5 })).toThrow(PageShotValidationError);
    expect(() => validatePageShotScene({ ...scene(), keyframes: [] })).toThrow(PageShotValidationError);
    expect(() =>
      validatePageShotScene({
        ...scene(),
        keyframes: [
          { at: 1, state: { x: 0 } },
        ],
      }),
    ).toThrow(/first keyframe must be at 0/);
    expect(() =>
      validatePageShotScene({
        ...scene(),
        keyframes: [
          { at: 0, state: { x: 0 } },
          { at: 0, state: { x: 1 } },
        ],
      }),
    ).toThrow(/strictly increasing/);
    expect(() =>
      evaluatePageShot(scene(), Number.POSITIVE_INFINITY),
    ).toThrow(PageShotValidationError);
  });

  it("interpolates numeric fields linearly and holds non-numeric fields", () => {
    const atOne = evaluatePageShot(scene(), 1);
    expect(atOne).toMatchObject({ time: 1, width: 1280, height: 720 });
    expect(atOne.state.x).toBeCloseTo(50, 6);
    expect(atOne.state.opacity).toBeCloseTo(0.5, 6);
    expect(atOne.state.title).toBe("Hello");
    expect(atOne.state.label).toBe("default");

    const atTwo = evaluatePageShot(scene(), 2);
    expect(atTwo.state.x).toBeCloseTo(100, 6);
    expect(atTwo.state.opacity).toBeCloseTo(1, 6);
    expect(atTwo.state.title).toBe("World");

    const atThree = evaluatePageShot(scene(), 3);
    expect(atThree.state.x).toBeCloseTo(200, 6);
  });

  it("supports step easing holding previous values until the next keyframe", () => {
    const atFive = evaluatePageShot(scene(), 5);
    expect(atFive.state.x).toBe(300);
    expect(atFive.state.opacity).toBe(1);
    expect(atFive.state.title).toBe("Hold");

    const atSix = evaluatePageShot(scene(), 6);
    expect(atSix.state.x).toBe(500);
    expect(atSix.state.opacity).toBe(0.5);
    expect(atSix.state.title).toBe("End");
  });

  it("clamps times outside [0, duration] to boundaries", () => {
    expect(evaluatePageShot(scene(), -5)).toMatchObject({ time: 0 });
    expect(evaluatePageShot(scene(), -5).state.x).toBe(0);
    const end = evaluatePageShot(scene(), 99);
    expect(end.time).toBe(10);
    expect(end.state.x).toBe(500);
    expect(end.state.title).toBe("End");
  });

  it("samples fixed-rate frame times without accumulating rounding drift", () => {
    const times = samplePageShotFrameTimes(scene());
    expect(times).toHaveLength(240);
    expect(times[0]).toBe(0);
    expect(times[23]).toBeCloseTo(23 / 24, 12);
    expect(times[239]).toBeCloseTo(239 / 24, 12);
    expect(samplePageShotFrameTimes({ ...scene(), duration: 10, fps: 30 })).toHaveLength(300);
  });

  it("is pure and order-independent (same t => identical serialized frame)", () => {
    const input = scene();
    const forward = samplePageShotFrameTimes(input).map((t) => serializePageShotFrame(evaluatePageShot(input, t)));
    const reverse = [...samplePageShotFrameTimes(input)]
      .reverse()
      .map((t) => serializePageShotFrame(evaluatePageShot(input, t)))
      .reverse();
    expect(reverse).toEqual(forward);

    const frameA = evaluatePageShot(input, 1.5);
    (frameA.state as Record<string, unknown>).x = "mutated";
    const frameB = evaluatePageShot(input, 1.5);
    expect(frameB.state.x).toBeCloseTo(75, 6);
    expect(input.keyframes[1].state.x).toBe(100);
    expect(input.variables?.label).toBe("default");
  });

  it("installs a frame(t) bridge on a page global and restores it on cleanup", () => {
    const target: Record<string, unknown> = {};
    const cleanup = installPageShotBridge(target, scene());
    const bridge = target[PAGESHOT_BRIDGE_GLOBAL] as { frame(t: number): ReturnType<typeof evaluatePageShot>; frameCount: number };
    expect(bridge.frameCount).toBe(240);
    expect(serializePageShotFrame(bridge.frame(1))).toBe(serializePageShotFrame(evaluatePageShot(scene(), 1)));
    cleanup();
    expect(PAGESHOT_BRIDGE_GLOBAL in target).toBe(false);

    const existing = { sentinel: true };
    target[PAGESHOT_BRIDGE_GLOBAL] = existing;
    const cleanupExisting = installPageShotBridge(target, scene());
    cleanupExisting();
    expect(target[PAGESHOT_BRIDGE_GLOBAL]).toBe(existing);
  });

  it("creates a bridge with metadata matching the scene", () => {
    const bridge = createPageShotBridge(scene());
    expect(bridge).toMatchObject({ duration: 10, fps: 24, width: 1280, height: 720, frameCount: 240 });
    expect(bridge.frame(0).state.title).toBe("Hello");
  });
});
