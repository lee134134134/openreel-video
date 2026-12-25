import type { Effect, Transform } from "../types/timeline";
import { DEFAULT_TRANSFORM } from "./transform-animator";

export interface WebGPUWorkerLayer {
  bitmap: ImageBitmap;
  transform?: Transform;
  effects?: Effect[];
  opacity?: number;
  borderRadius?: number;
}

export type WebGPUWorkerRequest =
  | { type: "init"; id: string; width: number; height: number }
  | { type: "render"; id: string; width: number; height: number; layers: WebGPUWorkerLayer[] }
  | { type: "dispose"; id: string };

export type WebGPUWorkerResponse =
  | { id: string; ok: true; type: "init" }
  | { id: string; ok: true; type: "render"; frame: ImageBitmap }
  | { id: string; ok: true; type: "dispose" }
  | { id: string; ok: false; error: string };

export function serializeWorkerLayer(layer: WebGPUWorkerLayer) {
  return {
    ...layer,
    transform: layer.transform ?? DEFAULT_TRANSFORM,
    effects: layer.effects ?? [],
    opacity: layer.opacity ?? 1,
    borderRadius: layer.borderRadius ?? 0,
  };
}

export interface WebGPUWorkerRendererOptions {
  createWorker?: () => Worker;
}

export interface WebGPUWorkerRendererStats {
  initializes: number;
  frames: number;
  errors: number;
  workerAvailable: boolean;
}

/**
 * G4: run the WebGPU compositor inside a Worker using OffscreenCanvas. The
 * main thread only transfers ImageBitmaps in and receives the composited
 * display frame, keeping render work off the UI thread. Callers should fall
 * back to RendererFactory when `isSupported()`/`initialize()` returns false.
 */
export class WebGPUWorkerRenderer {
  private readonly createWorker?: () => Worker;
  private worker: Worker | null = null;
  private nextId = 0;
  private initialized = false;
  private width = 0;
  private height = 0;
  private readonly counters = { initializes: 0, frames: 0, errors: 0 };
  private readonly pending = new Map<
    string,
    { resolve: (response: WebGPUWorkerResponse) => void; reject: (error: Error) => void }
  >();

  constructor(options: WebGPUWorkerRendererOptions = {}) {
    this.createWorker = options.createWorker;
  }

  /** Feature probe: Worker + OffscreenCanvas (WebGPU itself is checked in worker init). */
  static isSupported(): boolean {
    return typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined";
  }

  stats(): WebGPUWorkerRendererStats {
    return { ...this.counters, workerAvailable: this.worker !== null };
  }

  async initialize(width: number, height: number): Promise<boolean> {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    if (!this.createWorker && !WebGPUWorkerRenderer.isSupported()) return false;
    this.counters.initializes += 1;
    try {
      const worker = this.ensureWorker();
      const response = await this.send(worker, {
        type: "init",
        id: this.nextIdString(),
        width: this.width,
        height: this.height,
      });
      if (!response.ok) throw new Error(response.error);
      this.initialized = true;
      return true;
    } catch (error) {
      this.counters.errors += 1;
      this.disposeWorker();
      return false;
    }
  }

  async renderLayers(layers: WebGPUWorkerLayer[]): Promise<ImageBitmap | null> {
    if (!this.initialized || !this.worker) return null;
    this.counters.frames += 1;
    try {
      const response = await this.send(this.worker, {
        type: "render",
        id: this.nextIdString(),
        width: this.width,
        height: this.height,
        layers,
      });
      if (!response.ok || response.type !== "render") throw new Error(!response.ok ? response.error : "unexpected response");
      return response.frame;
    } catch (error) {
      this.counters.errors += 1;
      return null;
    }
  }

  dispose(): void {
    if (this.worker && this.initialized) {
      try {
        this.worker.postMessage({ type: "dispose", id: this.nextIdString() } satisfies WebGPUWorkerRequest);
      } catch {
        // Ignore teardown errors.
      }
    }
    this.initialized = false;
    this.disposeWorker();
    this.pending.clear();
  }

  private nextIdString(): string {
    return `gpu-worker-${++this.nextId}`;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker
      ? this.createWorker()
      : new Worker(new URL("./webgpu-render-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<WebGPUWorkerResponse>) => {
      const entry = this.pending.get(event.data.id);
      if (!entry) return;
      this.pending.delete(event.data.id);
      entry.resolve(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      const error = new Error(event.message || "webgpu worker error");
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.disposeWorker();
    };
    this.worker = worker;
    return worker;
  }

  private disposeWorker(): void {
    if (!this.worker) return;
    try {
      this.worker.terminate();
    } catch {
      // Ignore.
    }
    this.worker = null;
  }

  private send(worker: Worker, request: WebGPUWorkerRequest): Promise<WebGPUWorkerResponse> {
    return new Promise<WebGPUWorkerResponse>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        const transfer: Transferable[] = [];
        if (request.type === "render") {
          for (const layer of request.layers) {
            if (layer.bitmap) transfer.push(layer.bitmap);
          }
        }
        worker.postMessage(request, transfer);
      } catch (error) {
        this.pending.delete(request.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
