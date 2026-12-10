import { describe, expect, it } from "vitest";
import type { OpticalFlowFrame } from "./motion-optical-flow";
import { runMotionOpticalFlowTask } from "./motion-optical-flow-tasks";

function makeFrame(
  width: number,
  height: number,
  blockX: number,
  blockY: number,
  half: number,
): OpticalFlowFrame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const bright =
        Math.abs(x - blockX) <= half && Math.abs(y - blockY) <= half ? 250 : 25;
      data[index] = bright;
      data[index + 1] = bright;
      data[index + 2] = bright;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

describe("runMotionOpticalFlowTask", () => {
  it("tracks a single step", () => {
    const previous = makeFrame(40, 40, 18, 18, 3);
    const next = makeFrame(40, 40, 22, 20, 3);

    const response = runMotionOpticalFlowTask({
      kind: "step",
      previous,
      next,
      position: { x: 18, y: 18 },
      options: { blockRadius: 3, searchRadius: 8 },
    });

    expect(response.kind).toBe("step");
    if (response.kind !== "step") return;
    expect(response.sample.x).toBe(22);
    expect(response.sample.y).toBe(20);
    expect(response.sample.confidence).toBeGreaterThan(0);
  });

  it("tracks a path across frames", () => {
    const frames = [
      makeFrame(40, 40, 10, 20, 3),
      makeFrame(40, 40, 13, 20, 3),
      makeFrame(40, 40, 16, 21, 3),
    ];

    const response = runMotionOpticalFlowTask({
      kind: "path",
      frames,
      startPosition: { x: 10, y: 20 },
      options: { blockRadius: 3, searchRadius: 6 },
    });

    expect(response.kind).toBe("path");
    if (response.kind !== "path") return;
    expect(response.samples).toHaveLength(3);
    expect(response.samples[0]).toMatchObject({ x: 10, y: 20 });
    expect(response.samples[2].x).toBe(16);
    expect(response.samples[2].y).toBe(21);
  });
});
