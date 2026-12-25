import { describe, expect, it, vi, afterEach } from "vitest";
import {
  applyChromaKeyOp,
  applyMaskOp,
  applyStabilizeOp,
  executeFrameOp,
  trackCentroidOp,
} from "./frame-ops";
import { FrameOpsWorkerClient } from "./frame-ops-worker-client";

function rgba(width: number, height: number, pixel: (x: number, y: number) => number[]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixel(x, y);
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = a;
    }
  }
  return data;
}

describe("frame ops pure implementations (W4)", () => {
  it("applies a per-pixel alpha mask with strength", () => {
    const data = rgba(2, 1, () => [10, 20, 30, 200]);
    applyMaskOp(data, 2, 1, { maskAlpha: new Uint8Array([255, 0]), strength: 1 });
    expect(data[3]).toBe(200);
    expect(data[7]).toBe(0);
  });

  it("keys green chroma colour to transparent while keeping foreground", () => {
    const data = rgba(2, 1, (x) => (x === 0 ? [0, 255, 0, 255] : [200, 30, 30, 255]));
    applyChromaKeyOp(data, { keyColor: [0, 255, 0], similarity: 0.12, smoothness: 0.1 });
    expect(data[3]).toBe(0);
    expect(data[7]).toBe(255);
  });

  it("stabilizes by shifting pixels with inverse mapping", () => {
    const data = rgba(3, 1, (x) => [x * 10, 0, 0, 255]);
    const out = applyStabilizeOp(data, 3, 1, { dx: 1, dy: 0 });
    // Output x=0 samples x=1 (dx shift moves image right by 1).
    expect(out[0]).toBe(10);
    expect(out[4]).toBe(20);
    expect(out[8]).toBe(0);
  });

  it("computes brightness-weighted tracking centroid", () => {
    const data = rgba(3, 3, (x, y) => (x === 2 && y === 1 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
    const result = trackCentroidOp(data, 3, 3);
    expect(result.x).toBeCloseTo(2, 5);
    expect(result.y).toBeCloseTo(1, 5);
    expect(result.energy).toBeCloseTo(1 / 9, 5);
  });

  it("executes an op request and returns a transferred buffer", () => {
    const data = rgba(1, 1, () => [0, 255, 0, 255]);
    const response = executeFrameOp({
      id: "1",
      op: "chroma",
      width: 1,
      height: 1,
      buffer: data.buffer as ArrayBuffer,
      params: { keyColor: [0, 255, 0] },
    });
    expect(response.ok).toBe(true);
    expect(response.result?.kind).toBe("buffer");
    if (response.result?.kind === "buffer") {
      expect(new Uint8ClampedArray(response.result.buffer)[3]).toBe(0);
    }
  });
});

describe("FrameOpsWorkerClient (W4)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offloads ops to a Worker with zero-copy transfer and tracks stats", async () => {
    const workerInstances: FakeWorker[] = [];
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminated = false;
      posted: Array<{ request: unknown; transfer?: Transferable[] }> = [];
      terminate = vi.fn(() => {
        this.terminated = true;
      });
      constructor() {
        workerInstances.push(this);
      }
      postMessage(request: { id: string; op: string; width: number; height: number; buffer: ArrayBuffer; params?: unknown }, transfer?: Transferable[]) {
        this.posted.push({ request, transfer });
        const response = executeFrameOp(request as never);
        // Node structured clone does not detach synchronously like browsers;
        // emulate the zero-copy transfer semantics.
        const transferList = transfer ?? [];
        queueMicrotask(() => this.onmessage?.({ data: response } as MessageEvent));
        expect(transferList.length).toBe(1);
      }
    }
    const client = new FrameOpsWorkerClient({ createWorker: () => new FakeWorker() as unknown as Worker });
    const data = rgba(1, 1, () => [0, 255, 0, 255]);
    const result = await client.process("chroma", 1, 1, data, { keyColor: [0, 255, 0] });
    expect(result.executedInWorker).toBe(true);
    expect(result.data[3]).toBe(0);
    expect(client.stats()).toEqual({
      requests: 1,
      workerRequests: 1,
      inlineFallbacks: 0,
      errors: 0,
      workerAvailable: true,
    });
    expect(workerInstances[0].posted[0].request).toMatchObject({ op: "chroma", width: 1, height: 1 });
    client.dispose();
    expect(workerInstances[0].terminated).toBe(true);
  });

  it("falls back inline when Workers are unavailable", async () => {
    const client = new FrameOpsWorkerClient();
    const data = rgba(2, 1, () => [10, 20, 30, 200]);
    const result = await client.process("mask", 2, 1, data, {
      maskAlpha: new Uint8Array([255, 0]),
    });
    expect(result.executedInWorker).toBe(false);
    expect(result.data[3]).toBe(200);
    expect(result.data[7]).toBe(0);
    expect(client.stats()).toMatchObject({ requests: 1, workerRequests: 0, inlineFallbacks: 1, errors: 0 });
  });
});
