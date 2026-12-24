/**
 * Minimal typed request/response bridge for running a pure compute kernel in
 * a Web Worker.
 *
 * The client falls back to running the kernel on the current thread whenever
 * workers are unavailable (SSR, unit tests, restricted embeds) or the worker
 * fails, so callers never have to branch on the environment.
 */
import {
  getDefaultTaskPriorityScheduler,
  type TaskPriority,
  type TaskPriorityScheduler,
} from "./task-priority";

export interface RpcRequestMessage<TRequest> {
  type: "rpc-request";
  id: number;
  request: TRequest;
}

export interface RpcResponseMessage<TResponse> {
  type: "rpc-response";
  id: number;
  ok: boolean;
  result?: TResponse;
  error?: string;
}

export type RpcMessage<TRequest, TResponse> =
  | RpcRequestMessage<TRequest>
  | RpcResponseMessage<TResponse>;

/** The slice of a worker global scope the RPC server needs. */
export interface RpcWorkerScope<TRequest, TResponse> {
  onmessage:
    | ((event: MessageEvent<RpcRequestMessage<TRequest>>) => void)
    | null;
  postMessage(message: RpcResponseMessage<TResponse>, transfer?: Transferable[]): void;
}

export interface ServeRpcOptions<TResponse> {
  /** Buffers owned by the response that should be transferred, not copied. */
  transfer?: (response: TResponse) => Transferable[];
}

/**
 * Install an RPC handler on a worker global scope. Requests are handled one
 * at a time in arrival order; failures are reported back to the client.
 */
export function serveRpc<TRequest, TResponse>(
  scope: RpcWorkerScope<TRequest, TResponse>,
  handler: (request: TRequest) => TResponse | Promise<TResponse>,
  options: ServeRpcOptions<TResponse> = {},
): void {
  scope.onmessage = (event) => {
    const message = event.data;
    if (!message || message.type !== "rpc-request") return;
    const { id, request } = message;
    Promise.resolve()
      .then(() => handler(request))
      .then(
        (result) => {
          const transfer = options.transfer?.(result) ?? [];
          scope.postMessage(
            { type: "rpc-response", id, ok: true, result },
            transfer,
          );
        },
        (error: unknown) => {
          scope.postMessage({
            type: "rpc-response",
            id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
  };
}

export interface WorkerRpcLogEvent {
  /** Stable log namespace; defaults to `worker-rpc`. */
  label: string;
  event:
    | "worker-start-failed"
    | "worker-unavailable"
    | "worker-failed"
    | "worker-timeout"
    | "post-message-failed"
    | "handler-error"
    | "inline-fallback";
  reason?: string;
  requestId?: number;
  inlineFallbacks: number;
  timeouts: number;
  peakPending: number;
}

export interface WorkerRpcStats {
  label: string;
  workerAvailable: boolean;
  usingWorker: boolean;
  requests: number;
  workerStarts: number;
  workerStartFailures: number;
  workerFailures: number;
  handlerErrors: number;
  timeouts: number;
  postMessageFailures: number;
  inlineFallbacks: number;
  pending: number;
  peakPending: number;
  lastFallbackReason?: string;
}

export interface WorkerRpcClientOptions<TRequest, TResponse> {
  /** Creates the worker. Called lazily on the first request. */
  createWorker: () => Worker;
  /** Runs the kernel on the current thread (fallback and tests). */
  execute: (request: TRequest) => TResponse | Promise<TResponse>;
  /** Per-request timeout in milliseconds. 0 or undefined disables it. */
  timeoutMs?: number;
  /**
   * Re-run in-flight requests through `execute` when the worker dies.
   * Only valid for pure/replayable kernels. Defaults to true.
   */
  fallbackOnWorkerFailure?: boolean;
  /** Log namespace for structured worker diagnostics. */
  label?: string;
  /**
   * Structured diagnostics sink. Defaults to `console.warn` with a single
   * JSON line prefixed by `[${label}]` so logs stay greppable.
   */
  onEvent?: (event: WorkerRpcLogEvent) => void;
  /** Priority scheduler shared with playback/background analysis (M4). */
  scheduler?: TaskPriorityScheduler;
}

export interface WorkerRpcRequestOptions {
  /** Defaults to `interactive`; `background` yields while preview plays. */
  priority?: TaskPriority;
  signal?: AbortSignal;
}

interface PendingRequest<TRequest, TResponse> {
  request: TRequest;
  resolve: (response: TResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class WorkerRpcClient<TRequest, TResponse> {
  private readonly options: WorkerRpcClientOptions<TRequest, TResponse>;
  private readonly label: string;
  private readonly scheduler: TaskPriorityScheduler;
  private worker: Worker | null = null;
  private workerFailed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<
    number,
    PendingRequest<TRequest, TResponse>
  >();
  private readonly counters = {
    requests: 0,
    workerStarts: 0,
    workerStartFailures: 0,
    workerFailures: 0,
    handlerErrors: 0,
    timeouts: 0,
    postMessageFailures: 0,
    inlineFallbacks: 0,
    peakPending: 0,
  };
  private lastFallbackReason: string | undefined;

  constructor(options: WorkerRpcClientOptions<TRequest, TResponse>) {
    this.options = options;
    this.label = options.label?.trim() || "worker-rpc";
    this.scheduler = options.scheduler ?? getDefaultTaskPriorityScheduler();
  }

  /** True while requests are actually handled off the main thread. */
  get usingWorker(): boolean {
    return this.worker !== null && !this.workerFailed;
  }

  /** Snapshot of worker health/fallback counters for diagnostics and tests. */
  stats(): WorkerRpcStats {
    return {
      label: this.label,
      workerAvailable: typeof Worker !== "undefined",
      usingWorker: this.usingWorker,
      requests: this.counters.requests,
      workerStarts: this.counters.workerStarts,
      workerStartFailures: this.counters.workerStartFailures,
      workerFailures: this.counters.workerFailures,
      handlerErrors: this.counters.handlerErrors,
      timeouts: this.counters.timeouts,
      postMessageFailures: this.counters.postMessageFailures,
      inlineFallbacks: this.counters.inlineFallbacks,
      pending: this.pending.size,
      peakPending: this.counters.peakPending,
      ...(this.lastFallbackReason ? { lastFallbackReason: this.lastFallbackReason } : {}),
    };
  }

  async request(
    request: TRequest,
    requestOptions: WorkerRpcRequestOptions = {},
  ): Promise<TResponse> {
    this.counters.requests += 1;
    const priority = requestOptions.priority ?? "interactive";
    return this.scheduler.run(
      priority,
      () => this.dispatch(request),
      { signal: requestOptions.signal },
    );
  }

  private dispatch(request: TRequest): Promise<TResponse> {
    if (!this.canUseWorker()) {
      const reason =
        typeof Worker === "undefined"
          ? "Worker API unavailable in this environment"
          : this.lastFallbackReason ?? "worker already failed";
      this.emitEvent("worker-unavailable", { reason });
      return this.runInline(request, reason);
    }

    const worker = this.ensureWorker();
    if (!worker) {
      return this.runInline(
        request,
        this.lastFallbackReason ?? "worker creation failed",
      );
    }

    const id = this.nextRequestId++;
    return new Promise<TResponse>((resolve, reject) => {
      const timeoutMs = this.options.timeoutMs ?? 0;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              this.counters.timeouts += 1;
              const reason = `Worker request timed out after ${timeoutMs}ms`;
              this.emitEvent("worker-timeout", { reason, requestId: id });
              reject(new Error(reason));
            }, timeoutMs)
          : null;

      this.pending.set(id, { request, resolve, reject, timer });
      this.counters.peakPending = Math.max(
        this.counters.peakPending,
        this.pending.size,
      );

      try {
        const message: RpcRequestMessage<TRequest> = {
          type: "rpc-request",
          id,
          request,
        };
        worker.postMessage(message);
      } catch (error) {
        // Structured clone failed: keep the caller working on this thread.
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        this.counters.postMessageFailures += 1;
        const reason =
          error instanceof Error ? error.message : "postMessage failed";
        this.emitEvent("post-message-failed", { reason, requestId: id });
        Promise.resolve()
          .then(() => this.runInline(request, `postMessage failed: ${reason}`))
          .then(resolve, reject);
      }
    });
  }

  dispose(): void {
    this.workerFailed = true;
    this.worker?.terminate();
    this.worker = null;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error("Worker RPC client disposed"));
    }
    this.pending.clear();
  }

  private runInline(request: TRequest, reason: string): Promise<TResponse> {
    this.counters.inlineFallbacks += 1;
    this.lastFallbackReason = reason;
    this.emitEvent("inline-fallback", { reason });
    return Promise.resolve().then(() => this.options.execute(request));
  }

  private emitEvent(
    event: WorkerRpcLogEvent["event"],
    detail: { reason?: string; requestId?: number } = {},
  ): void {
    const payload: WorkerRpcLogEvent = {
      label: this.label,
      event,
      ...(detail.reason ? { reason: detail.reason } : {}),
      ...(detail.requestId !== undefined ? { requestId: detail.requestId } : {}),
      inlineFallbacks: this.counters.inlineFallbacks,
      timeouts: this.counters.timeouts,
      peakPending: this.counters.peakPending,
    };
    if (this.options.onEvent) {
      this.options.onEvent(payload);
      return;
    }
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn(`[${this.label}] ${JSON.stringify(payload)}`);
    }
  }

  private canUseWorker(): boolean {
    return !this.workerFailed && typeof Worker !== "undefined";
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    this.counters.workerStarts += 1;
    try {
      const worker = this.options.createWorker();
      worker.onmessage = (event: MessageEvent) => this.handleMessage(event);
      worker.onerror = (event: ErrorEvent) => {
        this.handleWorkerFailure(event.message || "Worker failed");
      };
      worker.onmessageerror = () => {
        this.handleWorkerFailure("Worker message could not be deserialized");
      };
      this.worker = worker;
      return worker;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.counters.workerStartFailures += 1;
      this.workerFailed = true;
      this.lastFallbackReason = `worker start failed: ${reason}`;
      this.emitEvent("worker-start-failed", { reason });
      return null;
    }
  }

  private handleMessage(event: MessageEvent): void {
    const message = event.data as RpcResponseMessage<TResponse> | undefined;
    if (!message || message.type !== "rpc-response") return;

    const pending = this.pending.get(message.id);
    if (!pending) return;

    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);

    if (message.ok) {
      pending.resolve(message.result as TResponse);
    } else {
      this.counters.handlerErrors += 1;
      const reason = message.error || "Worker request failed";
      this.emitEvent("handler-error", { reason, requestId: message.id });
      pending.reject(new Error(reason));
    }
  }

  private handleWorkerFailure(reason: string): void {
    this.workerFailed = true;
    this.worker?.terminate();
    this.worker = null;
    this.counters.workerFailures += 1;
    this.lastFallbackReason = `worker failed: ${reason}`;
    this.emitEvent("worker-failed", { reason });

    const fallbackOnFailure = this.options.fallbackOnWorkerFailure ?? true;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      if (fallbackOnFailure) {
        this.counters.inlineFallbacks += 1;
        this.emitEvent("inline-fallback", { reason: this.lastFallbackReason });
        Promise.resolve()
          .then(() => this.options.execute(pending.request))
          .then(pending.resolve, pending.reject);
      } else {
        pending.reject(new Error(reason));
      }
    }
    this.pending.clear();
  }
}
