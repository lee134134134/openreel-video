import type { Effect } from "../types/timeline";
import type { ColorGradingParams } from "./unified-effects-processor";
import { buildEffectFilterString } from "./effects-filter";

export interface EffectsWorkerRequest {
  id: string;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  filter: string;
  maskAlpha?: ArrayBuffer;
}

export interface EffectsWorkerResponse {
  id: string;
  ok: boolean;
  bitmap?: ImageBitmap;
  error?: string;
}

export interface EffectsWorkerClientOptions {
  createWorker?: () => Worker;
  inlineFallback?: boolean;
}

export interface EffectsWorkerClientStats {
  requests: number;
  workerRequests: number;
  inlineFallbacks: number;
  errors: number;
  workerAvailable: boolean;
}

export interface EffectsProcessResult {
  frame: ImageBitmap;
  executedInWorker: boolean;
}

async function renderInline(request: EffectsWorkerRequest): Promise<ImageBitmap> {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    throw new Error("OffscreenCanvas unavailable for inline effects");
  }
  const canvas = new OffscreenCanvas(request.width, request.height);
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
  ctx.filter = request.filter || "none";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(request.bitmap, 0, 0, canvas.width, canvas.height);
  ctx.filter = "none";
  return createImageBitmap(canvas, { premultiplyAlpha: "premultiply" });
}

/**
 * Effects chain worker bridge (W3): builds one CSS filter string via the shared
 * mapping and renders the frame on an OffscreenCanvas inside a Worker, so the
 * main thread only transfers/receives ImageBitmaps. Falls back to main-thread
 * rendering when Workers / OffscreenCanvas are unavailable (Safari).
 */
export class EffectsWorkerClient {
  private readonly createWorker?: () => Worker;
  private readonly inlineFallback: boolean;
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (response: EffectsWorkerResponse) => void; reject: (error: Error) => void }
  >();
  private readonly counters = { requests: 0, workerRequests: 0, inlineFallbacks: 0, errors: 0 };

  constructor(options: EffectsWorkerClientOptions = {}) {
    this.createWorker = options.createWorker;
    this.inlineFallback = options.inlineFallback !== false;
  }

  /** True when both Worker and OffscreenCanvas exist (Chromium/Electron). */
  static isSupported(): boolean {
    return typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined";
  }

  stats(): EffectsWorkerClientStats {
    return { ...this.counters, workerAvailable: this.worker !== null };
  }

  async processFrame(
    bitmap: ImageBitmap,
    effects: Effect[],
    colorGrading?: ColorGradingParams,
    options: { maskAlpha?: Uint8ClampedArray } = {},
  ): Promise<EffectsProcessResult> {
    this.counters.requests += 1;
    const filter = buildEffectFilterString(
      effects.filter((effect) => effect.enabled),
      colorGrading,
    );
    const width = bitmap.width || 1;
    const height = bitmap.height || 1;
    const id = `effects-${++this.nextId}`;
    const request: EffectsWorkerRequest = {
      id,
      bitmap,
      width,
      height,
      filter,
      maskAlpha: options.maskAlpha ? (options.maskAlpha.buffer as ArrayBuffer) : undefined,
    };
    const canUseWorker =
      typeof this.createWorker === "function" || EffectsWorkerClient.isSupported();
    if (canUseWorker) {
      try {
        const worker = this.ensureWorker();
        this.counters.workerRequests += 1;
        const response = await this.postToWorker(worker, request);
        if (!response.ok || !response.bitmap) {
          throw new Error(response.error ?? "effects worker failed");
        }
        return { frame: response.bitmap, executedInWorker: true };
      } catch (error) {
        this.counters.errors += 1;
        this.disposeWorker();
        if (!this.inlineFallback) throw error;
        // Worker transfer detaches the bitmap; fall through only when inline
        // rendering can still draw the source (e.g. pre-transfer failure).
      }
    }
    // Inline fallback needs a fresh bitmap if the transferred one was closed.
    const inlineBitmap = await renderInline({ ...request, bitmap });
    this.counters.inlineFallbacks += 1;
    return { frame: inlineBitmap, executedInWorker: false };
  }

  dispose(): void {
    this.disposeWorker();
    this.pending.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker
      ? this.createWorker()
      : new Worker(new URL("./effects-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<EffectsWorkerResponse>) => {
      const entry = this.pending.get(event.data.id);
      if (!entry) return;
      this.pending.delete(event.data.id);
      entry.resolve(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      const error = new Error(event.message || "effects worker error");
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
      // Ignore teardown errors.
    }
    this.worker = null;
  }

  private postToWorker(worker: Worker, request: EffectsWorkerRequest): Promise<EffectsWorkerResponse> {
    return new Promise<EffectsWorkerResponse>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        const transfer: Transferable[] = [request.bitmap];
        if (request.maskAlpha) transfer.push(request.maskAlpha);
        worker.postMessage(request, transfer);
      } catch (error) {
        this.pending.delete(request.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
