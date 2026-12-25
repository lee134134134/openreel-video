import { afterEach, describe, expect, it, vi } from "vitest";
import type { Effect } from "../types/timeline";
import { EffectsWorkerClient } from "./effects-worker-client";
import { buildEffectFilterString } from "./effects-filter";
import { UnifiedEffectsProcessor } from "./unified-effects-processor";

function bitmap(width = 64, height = 48) {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap;
}

const effects: Effect[] = [
  { id: "b", type: "brightness", enabled: true, params: { value: 0.25 } },
  { id: "blur", type: "blur", enabled: true, params: { radius: 4 } },
  { id: "off", type: "contrast", enabled: false, params: { value: 1 } },
];

describe("shared effects filter mapping (G3/W3)", () => {
  it("maps timeline effects and color grading to one CSS filter string", () => {
    expect(buildEffectFilterString(effects)).toBe("brightness(1.25) blur(4px)");
    expect(
      buildEffectFilterString([], { brightness: 0.1, contrast: 1.2, saturation: 0.8 }),
    ).toBe("brightness(1.1) contrast(1.2) saturate(0.8)");
  });
});

describe("EffectsWorkerClient (W3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("transfers the bitmap to a Worker and returns the processed bitmap", async () => {
    const output = bitmap();
    let instance: FakeWorker | null = null;
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminate = vi.fn();
      posted: Array<{ request: Record<string, unknown>; transfer?: Transferable[] }> = [];
      constructor() {
        instance = this;
      }
      postMessage(request: { id: string; bitmap: ImageBitmap }, transfer?: Transferable[]) {
        this.posted.push({ request: request as unknown as Record<string, unknown>, transfer });
        queueMicrotask(() =>
          this.onmessage?.({ data: { id: request.id, ok: true, bitmap: output } } as MessageEvent),
        );
      }
    }
    const client = new EffectsWorkerClient({ createWorker: () => new FakeWorker() as unknown as Worker });
    const result = await client.processFrame(bitmap(), effects);
    expect(result.executedInWorker).toBe(true);
    expect(result.frame).toBe(output);
    expect(instance!.posted[0].request.filter).toBe("brightness(1.25) blur(4px)");
    expect(instance!.posted[0].transfer?.length).toBe(1);
    expect(client.stats()).toMatchObject({ requests: 1, workerRequests: 1, errors: 0 });
  });

  it("falls back to main-thread OffscreenCanvas when Workers are unavailable", async () => {
    const drawImage = vi.fn();
    const blobBitmap = bitmap();
    class FakeOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return {
          filter: "none",
          clearRect: vi.fn(),
          drawImage,
        };
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => blobBitmap));
    vi.stubGlobal("Worker", undefined);
    const client = new EffectsWorkerClient();
    const result = await client.processFrame(bitmap(), effects);
    expect(result.executedInWorker).toBe(false);
    expect(result.frame).toBe(blobBitmap);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(client.stats()).toMatchObject({ requests: 1, workerRequests: 0, inlineFallbacks: 1 });
  });

  it("UnifiedEffectsProcessor prefers worker execution when supported", async () => {
    const output = bitmap();
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminate = vi.fn();
      postMessage(request: { id: string }) {
        queueMicrotask(() =>
          this.onmessage?.({ data: { id: request.id, ok: true, bitmap: output } } as MessageEvent),
        );
      }
    }
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return { filter: "none", clearRect: vi.fn(), drawImage: vi.fn() };
        }
      },
    );
    const processor = new UnifiedEffectsProcessor(64, 48);
    await processor.initialize();
    const result = await processor.processFrame(bitmap(), effects);
    expect(result.frame).toBe(output);
    expect(processor.getLastExecutionBackend()).toBe("worker");
    processor.dispose();
  });
});
