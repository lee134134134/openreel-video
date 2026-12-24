import {
  getDefaultTaskPriorityScheduler,
  type TaskPriority,
  type TaskPriorityScheduler,
} from "@openreel/core";
import type { WhisperModelKey } from "./whisper-models";

export interface WhisperChunk {
  text: string;
  timestamp: [number | null, number | null];
}

export interface WhisperProgressEvent {
  type: "model-progress" | "transcription-progress";
  [key: string]: unknown;
}

export interface WhisperRequestOptions {
  type: "load" | "transcribe";
  audio?: Float32Array;
  language?: string;
  model?: WhisperModelKey;
  onProgress?: (event: WhisperProgressEvent) => void;
  /** Defaults to `background` so captions yield while preview is playing. */
  priority?: TaskPriority;
}

export interface WhisperResponse {
  type: "ready" | "result";
  text?: string;
  chunks?: WhisperChunk[];
  model?: string;
  backend?: "webgpu" | "wasm";
}

interface PendingRequest {
  resolve: (response: WhisperResponse) => void;
  reject: (error: Error) => void;
  onProgress?: (event: WhisperProgressEvent) => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

/**
 * Shared Whisper worker manager. One worker (and its loaded ONNX model) is
 * reused across every caption/multicam analysis; after an idle period the
 * worker is terminated so its wasm/model memory can be reclaimed. The next
 * request transparently creates a fresh worker and reloads the local model.
 */
export class WhisperWorkerClient {
  private worker: Worker | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleTimeoutMs: number;
  private readonly createWorker: () => Worker;
  private readonly scheduler: TaskPriorityScheduler;

  constructor(
    options: {
      idleTimeoutMs?: number;
      createWorker?: () => Worker;
      scheduler?: TaskPriorityScheduler;
    } = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.scheduler = options.scheduler ?? getDefaultTaskPriorityScheduler();
    this.createWorker =
      options.createWorker ??
      (() => {
        if (typeof Worker === "undefined") throw new Error("字幕工作器尚未就绪。");
        return new Worker(new URL("./whisper-worker.ts", import.meta.url), { type: "module" });
      });
  }

  isWorkerActive(): boolean {
    return this.worker !== null;
  }

  request(options: WhisperRequestOptions): Promise<WhisperResponse> {
    const priority = options.priority ?? "background";
    return this.scheduler.run(priority, () => this.dispatch(options));
  }

  private dispatch(options: WhisperRequestOptions): Promise<WhisperResponse> {
    return new Promise<WhisperResponse>((resolve, reject) => {
      let worker: Worker;
      try {
        worker = this.ensureWorker();
      } catch (error) {
        reject(error instanceof Error ? error : new Error("字幕工作器尚未就绪。"));
        return;
      }
      this.clearIdleTimer();
      const requestId = crypto.randomUUID();
      this.pending.set(requestId, { resolve, reject, onProgress: options.onProgress });
      const payload = {
        requestId,
        type: options.type,
        audio: options.audio,
        language: options.language,
        model: options.model,
      };
      try {
        if (options.audio) {
          worker.postMessage(payload, [options.audio.buffer]);
        } else {
          worker.postMessage(payload);
        }
      } catch (error) {
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error("字幕请求发送失败。"));
        this.scheduleIdleRelease();
      }
    });
  }

  terminate(): void {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
    for (const pending of this.pending.values()) {
      pending.reject(new Error("Whisper worker terminated"));
    }
    this.pending.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      this.handleMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      const message = event.message || "Whisper worker failed";
      const pending = [...this.pending.values()];
      this.pending.clear();
      this.releaseWorker();
      for (const request of pending) request.reject(new Error(message));
    };
    this.worker = worker;
    return worker;
  }

  private handleMessage(data: Record<string, unknown> | null | undefined): void {
    if (!data) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";
    const pending = this.pending.get(requestId);
    if (!pending) return;
    const type = String(data.type ?? "");
    if (type === "model-progress" || type === "transcription-progress") {
      const { requestId: _requestId, ...event } = data;
      pending.onProgress?.(event as unknown as WhisperProgressEvent);
      return;
    }
    this.pending.delete(requestId);
    try {
      if (type === "error") {
        pending.reject(new Error(String(data.message ?? "本地转写失败。")));
      } else if (type === "ready") {
        pending.resolve({
          type: "ready",
          model: typeof data.model === "string" ? data.model : undefined,
          backend: data.backend === "webgpu" || data.backend === "wasm" ? data.backend : undefined,
        });
      } else if (type === "result") {
        pending.resolve({
          type: "result",
          text: String(data.text ?? ""),
          chunks: Array.isArray(data.chunks) ? (data.chunks as WhisperChunk[]) : [],
          model: typeof data.model === "string" ? data.model : undefined,
          backend: data.backend === "webgpu" || data.backend === "wasm" ? data.backend : undefined,
        });
      } else {
        pending.reject(new Error(`未知的 Whisper 响应: ${type || "(empty)"}`));
      }
    } finally {
      this.scheduleIdleRelease();
    }
  }

  private scheduleIdleRelease(): void {
    if (this.pending.size > 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.releaseWorker();
    }, this.idleTimeoutMs);
    (this.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private releaseWorker(): void {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
  }
}

let sharedClient: WhisperWorkerClient | null = null;

export function getWhisperWorkerClient(): WhisperWorkerClient {
  if (!sharedClient) sharedClient = new WhisperWorkerClient();
  return sharedClient;
}

export function resetWhisperWorkerClient(): void {
  sharedClient?.terminate();
  sharedClient = null;
}
