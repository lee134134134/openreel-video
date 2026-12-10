import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serveRpc,
  WorkerRpcClient,
  type RpcRequestMessage,
  type RpcResponseMessage,
  type RpcWorkerScope,
} from "./rpc";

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
