import { afterEach, describe, expect, it, vi } from "vitest";
import { WebGPURenderer } from "./webgpu-renderer-impl";

class TestOffscreenCanvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
}

describe("WebGPURenderer lifecycle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not report or recover from an intentional device teardown", async () => {
    vi.stubGlobal("OffscreenCanvas", TestOffscreenCanvas);
    let resolveLost: ((info: GPUDeviceLostInfo) => void) | undefined;
    const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    });
    const device = {
      lost,
      destroy: vi.fn(() =>
        resolveLost?.(
          {
            reason: "destroyed",
            message: "Device was destroyed",
          } as unknown as GPUDeviceLostInfo,
        ),
      ),
    } as unknown as GPUDevice;
    const renderer = new WebGPURenderer({
      canvas: {} as HTMLCanvasElement,
      width: 1920,
      height: 1080,
    });
    const internal = renderer as unknown as {
      device: GPUDevice | null;
      setupDeviceLossHandling: () => void;
      attemptDeviceRecreation: () => Promise<void>;
    };
    internal.device = device;
    internal.attemptDeviceRecreation = vi.fn(async () => undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const callback = vi.fn();
    renderer.onDeviceLost(callback);
    internal.setupDeviceLossHandling();

    renderer.destroy();
    await lost;
    await Promise.resolve();

    expect(device.destroy).toHaveBeenCalledOnce();
    expect(warning).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(internal.attemptDeviceRecreation).not.toHaveBeenCalled();
  });

  it("notifies listeners and attempts recovery on an unexpected device loss", async () => {
    vi.stubGlobal("OffscreenCanvas", TestOffscreenCanvas);
    let resolveLost: ((info: GPUDeviceLostInfo) => void) | undefined;
    const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    });
    const device = { lost } as unknown as GPUDevice;
    const renderer = new WebGPURenderer({
      canvas: {} as HTMLCanvasElement,
      width: 1920,
      height: 1080,
    });
    const internal = renderer as unknown as {
      device: GPUDevice | null;
      setupDeviceLossHandling: () => void;
      attemptDeviceRecreation: () => Promise<void>;
    };
    internal.device = device;
    internal.attemptDeviceRecreation = vi.fn(async () => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const callback = vi.fn();
    renderer.onDeviceLost(callback);
    internal.setupDeviceLossHandling();

    resolveLost?.({
      reason: "unknown",
      message: "GPU adapter reset",
    } as unknown as GPUDeviceLostInfo);
    await lost;
    await Promise.resolve();

    expect(console.warn).toHaveBeenCalled();
    expect(callback).toHaveBeenCalledOnce();
    expect(renderer.isLost()).toBe(true);
    expect(internal.attemptDeviceRecreation).toHaveBeenCalledOnce();
  });

  it("reuses readback staging buffers across frames and destroys them on teardown (L3/G2)", () => {
    vi.stubGlobal("OffscreenCanvas", TestOffscreenCanvas);
    vi.stubGlobal("GPUBufferUsage", { COPY_DST: 8, MAP_READ: 1 });
    const created: Array<{ size: number; destroy: ReturnType<typeof vi.fn> }> = [];
    const device = {
      lost: new Promise<GPUDeviceLostInfo>(() => undefined),
      destroy: vi.fn(),
      createBuffer: vi.fn((desc: { size: number }) => {
        const buffer = { size: desc.size, destroy: vi.fn() };
        created.push(buffer);
        return buffer;
      }),
    } as unknown as GPUDevice;
    const renderer = new WebGPURenderer({
      canvas: {} as HTMLCanvasElement,
      width: 64,
      height: 32,
    });
    const internal = renderer as unknown as {
      device: GPUDevice | null;
      acquireReadbackBuffer: (size: number) => GPUBuffer;
      readbackBuffers: GPUBuffer[];
    };
    internal.device = device;

    // Two alternating slots: frame 1 → slot 0, frame 2 → slot 1, frame 3 → slot 0.
    const first = internal.acquireReadbackBuffer(8192);
    const second = internal.acquireReadbackBuffer(8192);
    const third = internal.acquireReadbackBuffer(8192);
    expect(second).not.toBe(first);
    expect(third).toBe(first);
    expect(device.createBuffer).toHaveBeenCalledTimes(2);
    expect(created[0].size).toBe(8192);

    // Resizing destroys both pooled buffers and starts a fresh pool.
    const resized = internal.acquireReadbackBuffer(16384);
    expect(resized).not.toBe(first);
    expect(resized).not.toBe(second);
    expect(created[0].destroy).toHaveBeenCalledOnce();
    expect(created[1].destroy).toHaveBeenCalledOnce();
    expect(device.createBuffer).toHaveBeenCalledTimes(3);

    renderer.destroy();
    expect(created[2].destroy).toHaveBeenCalledOnce();
    expect(internal.readbackBuffers).toEqual([]);
  });

  it("releases staging resources across 10 teardown cycles (V2)", () => {
    vi.stubGlobal("OffscreenCanvas", TestOffscreenCanvas);
    vi.stubGlobal("GPUBufferUsage", { COPY_DST: 8, MAP_READ: 1 });
    for (let cycle = 0; cycle < 10; cycle += 1) {
      const device = {
        lost: new Promise<GPUDeviceLostInfo>(() => undefined),
        destroy: vi.fn(),
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      } as unknown as GPUDevice;
      const renderer = new WebGPURenderer({
        canvas: {} as HTMLCanvasElement,
        width: 64,
        height: 32,
      });
      const internal = renderer as unknown as {
        device: GPUDevice | null;
        acquireReadbackBuffer: (size: number) => GPUBuffer;
        readbackBuffers: GPUBuffer[];
      };
      internal.device = device;
      const buffer = internal.acquireReadbackBuffer(8192);
      renderer.destroy();
      expect(buffer.destroy).toHaveBeenCalledOnce();
      expect(device.destroy).toHaveBeenCalledOnce();
      expect(internal.readbackBuffers).toEqual([]);
    }
  });

  it("keeps device-lost listeners when recreating the device", async () => {
    vi.stubGlobal("OffscreenCanvas", TestOffscreenCanvas);
    const device = {
      lost: new Promise<GPUDeviceLostInfo>(() => undefined),
      destroy: vi.fn(),
    } as unknown as GPUDevice;
    const renderer = new WebGPURenderer({
      canvas: {} as HTMLCanvasElement,
      width: 1280,
      height: 720,
    });
    const internal = renderer as unknown as {
      device: GPUDevice | null;
      deviceLostCallbacks: Array<() => void>;
      initialize: () => Promise<boolean>;
    };
    internal.device = device;
    internal.initialize = vi.fn(async () => false);
    const callback = vi.fn();
    renderer.onDeviceLost(callback);

    const ok = await renderer.recreateDevice();

    expect(ok).toBe(false);
    expect(device.destroy).toHaveBeenCalledOnce();
    expect(internal.deviceLostCallbacks).toEqual([callback]);
    expect(renderer.isLost()).toBe(true);
  });
});
