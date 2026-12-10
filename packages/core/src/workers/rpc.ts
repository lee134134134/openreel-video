/**
 * Minimal typed request/response bridge for running a pure compute kernel in
 * a Web Worker.
 *
 * The client falls back to running the kernel on the current thread whenever
 * workers are unavailable (SSR, unit tests, restricted embeds) or the worker
 * fails, so callers never have to branch on the environment.
 */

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
}

interface PendingRequest<TRequest, TResponse> {
  request: TRequest;
  resolve: (response: TResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class WorkerRpcClient<TRequest, TResponse> {
  private readonly options: WorkerRpcClientOptions<TRequest, TResponse>;
  private worker: Worker | null = null;
  private workerFailed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<
    number,
    PendingRequest<TRequest, TResponse>
  >();

  constructor(options: WorkerRpcClientOptions<TRequest, TResponse>) {
    this.options = options;
  }

  /** True while requests are actually handled off the main thread. */
  get usingWorker(): boolean {
    return this.worker !== null && !this.workerFailed;
  }

  async request(request: TRequest): Promise<TResponse> {
    if (!this.canUseWorker()) return this.options.execute(request);

    const worker = this.ensureWorker();
    if (!worker) return this.options.execute(request);

    const id = this.nextRequestId++;
    return new Promise<TResponse>((resolve, reject) => {
      const timeoutMs = this.options.timeoutMs ?? 0;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(
                new Error(`Worker request timed out after ${timeoutMs}ms`),
              );
            }, timeoutMs)
          : null;

      this.pending.set(id, { request, resolve, reject, timer });

      try {
        const message: RpcRequestMessage<TRequest> = {
          type: "rpc-request",
          id,
          request,
        };
        worker.postMessage(message);
      } catch {
        // Structured clone failed: keep the caller working on this thread.
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        Promise.resolve(this.options.execute(request)).then(resolve, reject);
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

  private canUseWorker(): boolean {
    return !this.workerFailed && typeof Worker !== "undefined";
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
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
    } catch {
      this.workerFailed = true;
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
      pending.reject(new Error(message.error || "Worker request failed"));
    }
  }

  private handleWorkerFailure(reason: string): void {
    this.workerFailed = true;
    this.worker?.terminate();
    this.worker = null;

    const fallbackOnFailure = this.options.fallbackOnWorkerFailure ?? true;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      if (fallbackOnFailure) {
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
