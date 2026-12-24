import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleWasmPreload, type WasmModuleStatus } from "./index";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const readyStatus: WasmModuleStatus = {
  fft: "ready",
  wav: "ready",
  beatDetection: "ready",
};

describe("scheduleWasmPreload", () => {
  it("defers preloading until idle and runs once", async () => {
    vi.useFakeTimers();
    const preload = vi.fn(async () => readyStatus);
    scheduleWasmPreload({ preload, delayMs: 500 });
    expect(preload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(499);
    expect(preload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(preload).toHaveBeenCalledTimes(1);
  });

  it("uses requestIdleCallback when available", async () => {
    const idle = vi.fn((callback: () => void) => {
      callback();
      return 7;
    });
    const cancel = vi.fn();
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", cancel);
    const preload = vi.fn(async () => readyStatus);
    const stop = scheduleWasmPreload({ preload, timeoutMs: 900 });
    expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: 900 });
    await Promise.resolve();
    expect(preload).toHaveBeenCalledTimes(1);
    stop();
    expect(cancel).toHaveBeenCalledWith(7);
  });

  it("does not throw when preloading fails and reports the error", async () => {
    const error = new Error("wasm fetch failed");
    const onError = vi.fn();
    scheduleWasmPreload({
      preload: async () => {
        throw error;
      },
      onError,
      delayMs: 0,
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
  });

  it("can be cancelled before the idle callback fires", () => {
    vi.useFakeTimers();
    const preload = vi.fn(async () => readyStatus);
    const stop = scheduleWasmPreload({ preload, delayMs: 100 });
    stop();
    vi.advanceTimersByTime(200);
    expect(preload).not.toHaveBeenCalled();
  });
});
