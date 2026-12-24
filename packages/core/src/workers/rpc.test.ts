import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serveRpc,
  WorkerRpcClient,
  type RpcRequestMessage,
  type RpcResponseMessage,
  type RpcWorkerScope,
} from "./rpc";
import { TaskPriorityScheduler } from "./task-priority";

class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  readonly posted: RpcRequestMessage<number>[] = [];
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: RpcRequestMessage<number>): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  respond(id: number, result: number): void {
    const message: RpcResponseMessage<number> = {
      type: "rpc-response",
      id,
      ok: true,
      result,
    };
    this.onmessage?.({ data: message } as MessageEvent);
  }

  fail(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  static last(): FakeWorker {
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    if (!worker) throw new Error("No fake worker was created");
    return worker;
  }
}

function createClient(execute = (n: number) => n * 2) {
  return new WorkerRpcClient<number, number>({
    createWorker: () => new FakeWorker() as unknown as Worker,
    execute,
  });
}

describe("WorkerRpcClient", () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal("Worker", FakeWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips a request through the worker", async () => {
    const client = createClient();
    const pending = client.request(21);

    const worker = FakeWorker.last();
    expect(worker.posted).toHaveLength(1);
    expect(worker.posted[0]).toMatchObject({
      type: "rpc-request",
      request: 21,
    });

    worker.respond(worker.posted[0].id, 42);
    await expect(pending).resolves.toBe(42);
    expect(client.usingWorker).toBe(true);
    client.dispose();
  });

  it("runs inline when Worker is unavailable", async () => {
    vi.unstubAllGlobals();
    const client = createClient();
    await expect(client.request(5)).resolves.toBe(10);
    expect(client.usingWorker).toBe(false);
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("falls back to inline execution when the worker fails", async () => {
    const execute = vi.fn((n: number) => n + 1);
    const client = createClient(execute);
    const pending = client.request(9);

    FakeWorker.last().fail("boom");

    await expect(pending).resolves.toBe(10);
    expect(execute).toHaveBeenCalledWith(9);

    // Subsequent requests skip the dead worker entirely.
    await expect(client.request(1)).resolves.toBe(2);
    expect(FakeWorker.instances).toHaveLength(1);
    client.dispose();
  });

  it("rejects in-flight requests when fallback is disabled", async () => {
    const client = new WorkerRpcClient<number, number>({
      createWorker: () => new FakeWorker() as unknown as Worker,
      execute: (n) => n,
      fallbackOnWorkerFailure: false,
    });
    const pending = client.request(3);

    FakeWorker.last().fail("boom");

    await expect(pending).rejects.toThrow("boom");
    client.dispose();
  });

  it("propagates handler errors from the worker", async () => {
    const client = createClient();
    const pending = client.request(1);
    const worker = FakeWorker.last();

    worker.onmessage?.({
      data: {
        type: "rpc-response",
        id: worker.posted[0].id,
        ok: false,
        error: "kernel exploded",
      },
    } as MessageEvent);

    await expect(pending).rejects.toThrow("kernel exploded");
    client.dispose();
  });

  it("times out a stuck request", async () => {
    vi.useFakeTimers();
    try {
      const client = new WorkerRpcClient<number, number>({
        createWorker: () => new FakeWorker() as unknown as Worker,
        execute: (n) => n,
        timeoutMs: 1000,
      });
      const pending = client.request(1);

      vi.advanceTimersByTime(1001);

      await expect(pending).rejects.toThrow("timed out");
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects pending requests on dispose", async () => {
    const client = createClient();
    const pending = client.request(1);
    client.dispose();
    await expect(pending).rejects.toThrow("disposed");
    expect(FakeWorker.last().terminated).toBe(true);
  });

  it("reports worker health, backlog and fallback counters", async () => {
    const client = createClient();
    const first = client.request(1);
    const second = client.request(2);
    expect(client.stats()).toMatchObject({
      label: "worker-rpc",
      workerAvailable: true,
      usingWorker: true,
      requests: 2,
      workerStarts: 1,
      pending: 2,
      peakPending: 2,
    });

    const worker = FakeWorker.last();
    worker.respond(worker.posted[0].id, 2);
    worker.respond(worker.posted[1].id, 4);
    await expect(Promise.all([first, second])).resolves.toEqual([2, 4]);
    expect(client.stats()).toMatchObject({ pending: 0, inlineFallbacks: 0 });
    client.dispose();
  });

  it("records why inline fallback happened when Worker is unavailable", async () => {
    vi.unstubAllGlobals();
    const events: unknown[] = [];
    const client = new WorkerRpcClient<number, number>({
      createWorker: () => new FakeWorker() as unknown as Worker,
      execute: (n) => n * 2,
      label: "test-rpc",
      onEvent: (event) => events.push(event),
    });
    await expect(client.request(5)).resolves.toBe(10);
    expect(client.stats()).toMatchObject({
      label: "test-rpc",
      workerAvailable: false,
      usingWorker: false,
      inlineFallbacks: 1,
      lastFallbackReason: "Worker API unavailable in this environment",
    });
    expect(events).toContainEqual(expect.objectContaining({ label: "test-rpc", event: "worker-unavailable" }));
  });

  it("counts worker start failures and postMessage failures with fallback", async () => {
    const started = new WorkerRpcClient<number, number>({
      createWorker: () => {
        throw new Error("blocked");
      },
      execute: (n) => n + 1,
      onEvent: () => undefined,
    });
    await expect(started.request(3)).resolves.toBe(4);
    expect(started.stats()).toMatchObject({
      workerStarts: 1,
      workerStartFailures: 1,
      inlineFallbacks: 1,
    });
    expect(started.stats().lastFallbackReason).toContain("worker start failed: blocked");

    class ThrowingWorker extends FakeWorker {
      override postMessage(): void {
        throw new Error("data clone error");
      }
    }
    const postFailed = new WorkerRpcClient<number, number>({
      createWorker: () => new ThrowingWorker() as unknown as Worker,
      execute: (n) => n * 10,
      onEvent: () => undefined,
    });
    await expect(postFailed.request(2)).resolves.toBe(20);
    expect(postFailed.stats()).toMatchObject({
      postMessageFailures: 1,
      inlineFallbacks: 1,
      peakPending: 1,
    });
  });

  it("counts worker failures, handler errors and timeouts", async () => {
    const events: Array<Record<string, unknown>> = [];
    const client = new WorkerRpcClient<number, number>({
      createWorker: () => new FakeWorker() as unknown as Worker,
      execute: (n) => n + 1,
      label: "stats-rpc",
      onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    });
    const pending = client.request(4);
    const worker = FakeWorker.last();
    worker.onmessage?.({
      data: { type: "rpc-response", id: worker.posted[0].id, ok: false, error: "boom" },
    } as MessageEvent);
    await expect(pending).rejects.toThrow("boom");
    expect(client.stats()).toMatchObject({ handlerErrors: 1 });
    const second = client.request(1);
    worker.respond(worker.posted[1].id, 2);
    await expect(second).resolves.toBe(2);
    worker.fail("worker died");
    await expect(client.request(5)).resolves.toBe(6);
    expect(client.stats()).toMatchObject({
      workerFailures: 1,
      inlineFallbacks: 1,
      peakPending: 1,
    });
    expect(events).toContainEqual(expect.objectContaining({ label: "stats-rpc", event: "worker-failed", reason: "worker died" }));
    client.dispose();

    vi.useFakeTimers();
    try {
      const timed = new WorkerRpcClient<number, number>({
        createWorker: () => new FakeWorker() as unknown as Worker,
        execute: (n) => n,
        timeoutMs: 1000,
        onEvent: () => undefined,
      });
      const stuck = timed.request(1);
      vi.advanceTimersByTime(1001);
      await expect(stuck).rejects.toThrow("timed out");
      expect(timed.stats()).toMatchObject({ timeouts: 1, pending: 0 });
      timed.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WorkerRpcClient task priority (M4)", () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal("Worker", FakeWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queues background requests until the preview lease is released", async () => {
    const scheduler = new TaskPriorityScheduler();
    const client = new WorkerRpcClient<number, number>({
      createWorker: () => new FakeWorker() as unknown as Worker,
      execute: (n) => n + 100,
      scheduler,
      onEvent: () => undefined,
    });
    const lease = scheduler.beginForeground("preview");
    const pending = client.request(1, { priority: "background" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.stats()).toMatchObject({ requests: 1, workerStarts: 0, pending: 0 });
    expect(scheduler.stats()).toMatchObject({ waitingBackground: 1, backgroundWaited: 1 });

    scheduler.releaseLease(lease);
    await vi.waitFor(() => {
      expect(client.stats().workerStarts).toBe(1);
    });
    const worker = FakeWorker.last();
    worker.respond(worker.posted[0].id, 2);
    await expect(pending).resolves.toBe(2);
    expect(scheduler.stats()).toMatchObject({ completed: 1, waitingBackground: 0 });
    client.dispose();
  });

  it("aborts a queued background request when its signal fires", async () => {
    const scheduler = new TaskPriorityScheduler();
    const created = vi.fn(() => new FakeWorker() as unknown as Worker);
    const client = new WorkerRpcClient<number, number>({
      createWorker: created,
      execute: (n) => n,
      scheduler,
      onEvent: () => undefined,
    });
    const lease = scheduler.beginForeground("preview");
    const controller = new AbortController();
    const pending = client.request(3, { priority: "background", signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(created).not.toHaveBeenCalled();
    scheduler.releaseLease(lease);
    client.dispose();
  });
});

describe("serveRpc", () => {
  it("answers requests and reports handler errors", async () => {
    const posted: RpcResponseMessage<number>[] = [];
    const scope = {
      onmessage: null,
      postMessage: (message: RpcResponseMessage<number>) => {
        posted.push(message);
      },
    } as RpcWorkerScope<number, number>;

    serveRpc(scope, (request) => {
      if (request < 0) throw new Error("negative");
      return request * 2;
    });

    scope.onmessage?.({
      data: { type: "rpc-request", id: 7, request: 21 },
    } as MessageEvent<RpcRequestMessage<number>>);
    scope.onmessage?.({
      data: { type: "rpc-request", id: 8, request: -1 },
    } as MessageEvent<RpcRequestMessage<number>>);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(posted[0]).toMatchObject({ id: 7, ok: true, result: 42 });
    expect(posted[1]).toMatchObject({ id: 8, ok: false, error: "negative" });
  });
});
