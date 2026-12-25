import { afterEach, describe, expect, it, vi } from "vitest";
import { WebGPUWorkerRenderer, serializeWorkerLayer } from "./webgpu-worker-renderer";

function fakeBitmap(width = 64, height = 48) {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap;
}

describe("WebGPUWorkerRenderer (G4)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("initializes worker, transfers layers, and returns the display frame", async () => {
    const frame = fakeBitmap(128, 72);
    let instance: FakeWorker | null = null;
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminated = false;
      terminate = vi.fn(() => {
        this.terminated = true;
      });
      posted: Array<{ request: Record<string, unknown>; transfer?: Transferable[] }> = [];
      constructor() {
        instance = this;
      }
      postMessage(request: Record<string, unknown>, transfer?: Transferable[]) {
        this.posted.push({ request, transfer });
        if (request.type === "init") {
          queueMicrotask(() =>
            this.onmessage?.({ data: { id: request.id, ok: true, type: "init" } } as MessageEvent),
          );
        } else if (request.type === "render") {
          queueMicrotask(() =>
            this.onmessage?.({ data: { id: request.id, ok: true, type: "render", frame } } as MessageEvent),
          );
        }
      }
    }
    const renderer = new WebGPUWorkerRenderer({ createWorker: () => new FakeWorker() as unknown as Worker });
    expect(await renderer.initialize(128, 72)).toBe(true);
    const layer = fakeBitmap();
    const result = await renderer.renderLayers([{ bitmap: layer, opacity: 0.5 }]);
    expect(result).toBe(frame);
    expect(instance!.posted[0].request).toMatchObject({ type: "init", width: 128, height: 72 });
    const renderReq = instance!.posted[1];
    expect(renderReq.request.type).toBe("render");
    expect(renderReq.transfer).toEqual([layer]);
    expect(renderer.stats()).toMatchObject({ initializes: 1, frames: 1, errors: 0, workerAvailable: true });
    renderer.dispose();
    expect(instance!.terminated).toBe(true);
  });

  it("serializes default transform/effects for worker layers", () => {
    const bitmap = fakeBitmap();
    const serialized = serializeWorkerLayer({ bitmap });
    expect(serialized.opacity).toBe(1);
    expect(serialized.borderRadius).toBe(0);
    expect(serialized.effects).toEqual([]);
    expect(serialized.transform).toBeTruthy();
  });

  it("reports unsupported and returns false when Worker is unavailable", async () => {
    vi.stubGlobal("Worker", undefined);
    vi.stubGlobal("OffscreenCanvas", undefined);
    const renderer = new WebGPUWorkerRenderer();
    expect(WebGPUWorkerRenderer.isSupported()).toBe(false);
    expect(await renderer.initialize(64, 48)).toBe(false);
    expect(renderer.stats().workerAvailable).toBe(false);
  });

  it("returns null frame and counts error when worker init fails", async () => {
    class FailingWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminate = vi.fn();
      postMessage(request: { id: string }) {
        queueMicrotask(() =>
          this.onmessage?.({ data: { id: request.id, ok: false, error: "no adapter" } } as MessageEvent),
        );
      }
    }
    const renderer = new WebGPUWorkerRenderer({ createWorker: () => new FailingWorker() as unknown as Worker });
    expect(await renderer.initialize(64, 48)).toBe(false);
    expect(await renderer.renderLayers([{ bitmap: fakeBitmap() }])).toBeNull();
    expect(renderer.stats().errors).toBe(1);
  });
});
