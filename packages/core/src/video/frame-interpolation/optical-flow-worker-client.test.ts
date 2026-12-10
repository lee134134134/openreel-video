import { afterEach, describe, expect, it, vi } from "vitest";
import { OpticalFlowWorkerClient } from "./optical-flow-worker-client";
import type { InterpolationConfig } from "./types";

const CONFIG: InterpolationConfig = {
  quality: "low",
  blockSize: 8,
  searchRadius: 8,
  pyramidLevels: 1,
};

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

function fakeFrame(width = 4, height = 4): ImageData {
  return {
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  } as unknown as ImageData;
}

describe("OpticalFlowWorkerClient", () => {
  afterEach(() => {
    FakeWorker.instances = [];
    vi.unstubAllGlobals();
  });

  it("resolves the flow field returned by the worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const client = new OpticalFlowWorkerClient(CONFIG);

    const pending = client.computeFlowField(fakeFrame(), fakeFrame());
    const worker = FakeWorker.instances[0];
    expect(worker.posted).toHaveLength(1);

    worker.respond(worker.posted[0].id, {
      kind: "flow",
      flow: { width: 1, height: 1, vectors: new Float32Array([3, 4]) },
    });

    await expect(pending).resolves.toMatchObject({ width: 1, height: 1 });
    expect(client.usingWorker).toBe(true);
    client.dispose();
    expect(worker.terminated).toBe(true);
  });

  it("rejects an unexpected worker response", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const client = new OpticalFlowWorkerClient(CONFIG);

    const pending = client.computeFlowField(fakeFrame(), fakeFrame());
    const worker = FakeWorker.instances[0];
    worker.respond(worker.posted[0].id, { kind: "warp" });

    await expect(pending).rejects.toThrow("Unexpected optical flow");
    client.dispose();
  });
});
