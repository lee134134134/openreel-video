import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  runOpticalFlowTask,
  type OpticalFlowFramePayload,
} from "./optical-flow-tasks";
import type { InterpolationConfig } from "./types";

class TestImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(
    dataOrWidth: Uint8ClampedArray | number,
    widthOrHeight: number,
    height?: number,
  ) {
    if (typeof dataOrWidth === "number") {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    } else {
      this.data = dataOrWidth;
      this.width = widthOrHeight;
      this.height = height ?? 0;
    }
  }
}

beforeAll(() => {
  if (typeof globalThis.ImageData === "undefined") {
    vi.stubGlobal("ImageData", TestImageData);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const WIDTH = 48;
const HEIGHT = 48;

const CONFIG: InterpolationConfig = {
  quality: "low",
  blockSize: 8,
  searchRadius: 8,
  pyramidLevels: 1,
};

function makeTexture(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const index = (y * WIDTH + x) * 4;
      const value = ((x * 37 + y * 101) % 200) + 30;
      data[index] = value;
      data[index + 1] = (value * 7) % 255;
      data[index + 2] = (value * 13) % 255;
      data[index + 3] = 255;
    }
  }
  return data;
}

function shiftedFrame(
  source: Uint8ClampedArray,
  dx: number,
  dy: number,
): OpticalFlowFramePayload {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const sx = Math.min(WIDTH - 1, Math.max(0, x - dx));
      const sy = Math.min(HEIGHT - 1, Math.max(0, y - dy));
      const from = (sy * WIDTH + sx) * 4;
      const to = (y * WIDTH + x) * 4;
      data[to] = source[from];
      data[to + 1] = source[from + 1];
      data[to + 2] = source[from + 2];
      data[to + 3] = 255;
    }
  }
  return { width: WIDTH, height: HEIGHT, data };
}

describe("runOpticalFlowTask", () => {
  it("recovers the translation between two frames", async () => {
    const texture = makeTexture();
    const frame1: OpticalFlowFramePayload = {
      width: WIDTH,
      height: HEIGHT,
      data: texture,
    };
    const frame2 = shiftedFrame(texture, 4, 2);

    const response = await runOpticalFlowTask({
      kind: "flow",
      config: CONFIG,
      frame1,
      frame2,
    });

    expect(response.kind).toBe("flow");
    if (response.kind !== "flow") return;

    const blockX = Math.floor(24 / CONFIG.blockSize);
    const blockY = Math.floor(24 / CONFIG.blockSize);
    const index = (blockY * response.flow.width + blockX) * 2;
    expect(response.flow.vectors[index]).toBe(4);
    expect(response.flow.vectors[index + 1]).toBe(2);
  });

  it("warps and blends two frames", async () => {
    const texture = makeTexture();
    const frame1: OpticalFlowFramePayload = {
      width: WIDTH,
      height: HEIGHT,
      data: texture,
    };
    const frame2 = shiftedFrame(texture, 4, 2);

    const flowResponse = await runOpticalFlowTask({
      kind: "flow",
      config: CONFIG,
      frame1,
      frame2,
    });
    if (flowResponse.kind !== "flow") throw new Error("expected flow");

    const response = await runOpticalFlowTask({
      kind: "warp",
      config: CONFIG,
      frame1,
      frame2,
      flow: flowResponse.flow,
      t: 0.5,
    });

    expect(response.kind).toBe("warp");
    if (response.kind !== "warp") return;
    expect(response.frame.width).toBe(WIDTH);
    expect(response.frame.height).toBe(HEIGHT);
    expect(response.frame.data).toHaveLength(WIDTH * HEIGHT * 4);
    expect(response.frame.data[3]).toBe(255);
  });
});
