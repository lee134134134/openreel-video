import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionOpticalFlowWorkerClient } from "./motion-optical-flow-worker-client";
import type { OpticalFlowFrame } from "./motion-optical-flow";

class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  readonly posted: Array<{ id: number }> = [];
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: { id: number }): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  respond(id: number, result: unknown): void {
    this.onmessage?.({
      data: { type: "rpc-response", id, ok: true, result },
    } as MessageEvent);
  }
}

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

describe("MotionOpticalFlowWorkerClient", () => {
  afterEach(() => {
    FakeWorker.instances = [];
    vi.unstubAllGlobals();
  });

  it("runs inline when Worker is unavailable", async () => {
    const client = new MotionOpticalFlowWorkerClient();
    const sample = await client.trackStep(
      makeFrame(40, 40, 18, 18, 3),
      makeFrame(40, 40, 22, 20, 3),
      { x: 18, y: 18 },
      { blockRadius: 3, searchRadius: 8 },
    );

    expect(sample).toMatchObject({ x: 22, y: 20 });
    expect(client.usingWorker).toBe(false);
    client.dispose();
  });

  it("resolves the sample returned by the worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const client = new MotionOpticalFlowWorkerClient();

    const pending = client.trackStep(
      makeFrame(10, 10, 4, 4, 1),
      makeFrame(10, 10, 5, 4, 1),
      { x: 4, y: 4 },
    );
    const worker = FakeWorker.instances[0];
    worker.respond(worker.posted[0].id, {
      kind: "step",
      sample: { x: 5, y: 4, confidence: 0.9 },
    });

    await expect(pending).resolves.toMatchObject({ x: 5, y: 4 });
    expect(client.usingWorker).toBe(true);
    client.dispose();
    expect(worker.terminated).toBe(true);
  });
});
