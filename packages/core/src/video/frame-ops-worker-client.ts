import {
  executeFrameOp,
  type FrameOpKind,
  type FrameOpParams,
  type FrameOpRequest,
  type FrameOpResponse,
} from "./frame-ops";

export interface FrameOpsClientOptions {
  createWorker?: () => Worker;
  inlineFallback?: boolean;
}

export interface FrameOpsCallResult {
  data: Uint8ClampedArray;
  tracking?: { x: number; y: number; energy: number };
  executedInWorker: boolean;
}

export interface FrameOpsClientStats {
  requests: number;
  workerRequests: number;
  inlineFallbacks: number;
  errors: number;
  workerAvailable: boolean;
}

/**
 * Offloads per-frame mask / chroma-key / stabilization / tracking work to a
 * dedicated Worker with zero-copy ArrayBuffer transfers (W4). Falls back to the
 * same pure implementation inline when Workers are unavailable or fail.
 */
export class FrameOpsWorkerClient {
  private readonly createWorker?: () => Worker;
  private readonly inlineFallback: boolean;
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (response: FrameOpResponse) => void; reject: (error: Error) => void }
  >();
  private readonly counters = {
    requests: 0,
    workerRequests: 0,
    inlineFallbacks: 0,
    errors: 0,
  };

  constructor(options: FrameOpsClientOptions = {}) {
    this.createWorker = options.createWorker;
    this.inlineFallback = options.inlineFallback !== false;
  }

  static isSupported(): boolean {
    return typeof Worker !== "undefined";
  }

  private static defaultCreateWorker(): Worker {
    return new Worker(new URL("./frame-ops-worker.ts", import.meta.url), {
      type: "module",
    });
  }

  stats(): FrameOpsClientStats {
    return { ...this.counters, workerAvailable: this.worker !== null };
  }

  async process(
    op: FrameOpKind,
    width: number,
    height: number,
    data: Uint8ClampedArray,
    params?: FrameOpParams,
  ): Promise<FrameOpsCallResult> {
    this.counters.requests += 1;
    const id = `frame-op-${++this.nextId}`;
    const canUseWorker =
      typeof Worker !== "undefined" || typeof this.createWorker === "function";
    if (canUseWorker) {
      try {
        const worker = this.ensureWorker();
        const request: FrameOpRequest = {
          id,
          op,
          width,
          height,
          buffer: data.buffer as ArrayBuffer,
          params,
        };
        this.counters.workerRequests += 1;
        const response = await this.postToWorker(worker, request);
        if (!response.ok) throw new Error(response.error ?? "frame worker failed");
        return this.toResult(response, width, height, true);
      } catch (error) {
        this.counters.errors += 1;
        this.disposeWorker();
        // A transferred ArrayBuffer is detached on the main thread, so an
        // inline retry is only safe when the transfer never happened.
        if (!this.inlineFallback || data.byteLength === 0) throw error;
      }
    }
    const response = executeFrameOp({
      id,
      op,
      width,
      height,
      buffer: data.buffer as ArrayBuffer,
      params,
    });
    if (!response.ok) throw new Error(response.error ?? "frame op failed");
    this.counters.inlineFallbacks += 1;
    return this.toResult(response, width, height, false);
  }

  dispose(): void {
    this.disposeWorker();
    this.pending.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker ? this.createWorker() : FrameOpsWorkerClient.defaultCreateWorker();
    worker.onmessage = (event: MessageEvent<FrameOpResponse>) => {
      const response = event.data;
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      entry.resolve(response);
    };
    worker.onerror = (event: ErrorEvent) => {
      const error = new Error(event.message || "frame worker error");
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

  private postToWorker(worker: Worker, request: FrameOpRequest): Promise<FrameOpResponse> {
    return new Promise<FrameOpResponse>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        worker.postMessage(request, [request.buffer]);
      } catch (error) {
        this.pending.delete(request.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private toResult(
    response: FrameOpResponse,
    width: number,
    height: number,
    executedInWorker: boolean,
  ): FrameOpsCallResult {
    if (response.result?.kind === "track") {
      return {
        data: new Uint8ClampedArray(width * height * 4),
        tracking: {
          x: response.result.x,
          y: response.result.y,
          energy: response.result.energy,
        },
        executedInWorker,
      };
    }
    const buffer = response.result?.buffer ?? new ArrayBuffer(0);
    return { data: new Uint8ClampedArray(buffer), executedInWorker };
  }
}
