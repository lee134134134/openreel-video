import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskPriorityScheduler } from "@openreel/core";
import { WhisperWorkerClient } from "./whisper-client";

class FakeWorker {
  onmessage: ((event: MessageEvent<Record<string, unknown>>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: Array<{ payload: Record<string, unknown>; transfer?: Transferable[] }> = [];
  terminated = false;
  terminate = vi.fn(() => {
    this.terminated = true;
  });

  postMessage(payload: Record<string, unknown>, transfer?: Transferable[]): void {
    this.posted.push({ payload, transfer });
  }

  emit(data: Record<string, unknown>): void {
    this.onmessage?.({ data } as MessageEvent<Record<string, unknown>>);
  }
}

function createClient() {
  const workers: FakeWorker[] = [];
  const client = new WhisperWorkerClient({
    idleTimeoutMs: 5_000,
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
  });
  return { client, workers };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WhisperWorkerClient", () => {
  it("reuses one worker/model across sequential analyses and routes progress", async () => {
    const { client, workers } = createClient();
    const events: Array<Record<string, unknown>> = [];
    const first = client.request({
      type: "transcribe",
      audio: new Float32Array([0.1, 0.2]),
      model: "fast",
      onProgress: (event) => events.push(event as unknown as Record<string, unknown>),
    });
    const firstId = String(workers[0]?.posted[0]?.payload.requestId);
    workers[0]?.emit({ requestId: firstId, type: "model-progress", status: "progress", progress: 0.5 });
    workers[0]?.emit({
      requestId: firstId,
      type: "result",
      text: "hello",
      chunks: [{ text: "hello", timestamp: [0, 1] }],
      model: "fast",
      backend: "wasm",
    });
    await expect(first).resolves.toEqual({
      type: "result",
      text: "hello",
      chunks: [{ text: "hello", timestamp: [0, 1] }],
      model: "fast",
      backend: "wasm",
    });
    expect(workers[0]?.posted[0]?.transfer).toHaveLength(1);

    const second = client.request({ type: "load", model: "accurate" });
    expect(workers).toHaveLength(1);
    const secondId = String(workers[0]?.posted[1]?.payload.requestId);
    workers[0]?.emit({ requestId: secondId, type: "ready", model: "accurate", backend: "webgpu" });
    await expect(second).resolves.toEqual({
      type: "ready",
      model: "accurate",
      backend: "webgpu",
    });
    expect(events).toEqual([{ type: "model-progress", status: "progress", progress: 0.5 }]);
    expect(workers[0]?.terminated).toBe(false);
    client.terminate();
  });

  it("releases the worker after the idle timeout and recreates it on demand", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient();
    const first = client.request({ type: "load", model: "fast" });
    const firstId = String(workers[0]?.posted[0]?.payload.requestId);
    workers[0]?.emit({ requestId: firstId, type: "ready", model: "fast", backend: "wasm" });
    await first;
    expect(workers[0]?.terminated).toBe(false);

    vi.advanceTimersByTime(5_000);
    expect(workers[0]?.terminated).toBe(true);
    expect(client.isWorkerActive()).toBe(false);

    const second = client.request({ type: "load", model: "fast" });
    expect(workers).toHaveLength(2);
    const secondId = String(workers[1]?.posted[0]?.payload.requestId);
    workers[1]?.emit({ requestId: secondId, type: "ready", model: "fast", backend: "wasm" });
    await second;
    client.terminate();
  });

  it("defers background analysis until preview playback releases its lease (M4)", async () => {
    const scheduler = new TaskPriorityScheduler();
    const workers: FakeWorker[] = [];
    const client = new WhisperWorkerClient({
      idleTimeoutMs: 5_000,
      scheduler,
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as Worker;
      },
    });
    const lease = scheduler.beginForeground("preview");
    const pending = client.request({ type: "load", model: "fast" });
    await Promise.resolve();
    expect(workers).toHaveLength(0);
    expect(scheduler.stats()).toMatchObject({ waitingBackground: 1, backgroundWaited: 1 });

    scheduler.releaseLease(lease);
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    const requestId = String(workers[0]?.posted[0]?.payload.requestId);
    workers[0]?.emit({ requestId, type: "ready", model: "fast", backend: "wasm" });
    await expect(pending).resolves.toEqual({ type: "ready", model: "fast", backend: "wasm" });
    expect(scheduler.stats().completed).toBe(1);
    client.terminate();
  });

  it("rejects the matching request when the worker reports an error", async () => {
    const { client, workers } = createClient();
    const first = client.request({ type: "transcribe", audio: new Float32Array([0.1]) });
    const firstId = String(workers[0]?.posted[0]?.payload.requestId);
    const second = client.request({ type: "load", model: "fast" });
    const secondId = String(workers[0]?.posted[1]?.payload.requestId);
    workers[0]?.emit({ requestId: firstId, type: "error", message: "模型下载失败" });
    await expect(first).rejects.toThrow("模型下载失败");
    workers[0]?.emit({ requestId: secondId, type: "ready", model: "fast", backend: "wasm" });
    await expect(second).resolves.toMatchObject({ type: "ready" });
    client.terminate();
  });
});
