import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DSP_WASM_URL,
  DSP_WORKLET_NAME,
  DspRingBuffer,
  createDspAnalysisNode,
  dspWorkletCode,
  loadDspWorklet,
  loadEffectsWorklet,
} from "./effects-worklet-processor";
import { RealtimeAudioProcessor } from "./realtime-processor";

describe("DspRingBuffer (W6)", () => {
  it("preserves records FIFO across wrap-around and refuses overrun with a counter", () => {
    const ring = new DspRingBuffer(8);
    expect(ring.pushFrame([1, 2, 3])).toBe(true);
    expect(ring.pushFrame([4, 5, 6])).toBe(true);
    expect(ring.availableFloats()).toBe(6);
    expect(ring.pushFrame([7, 8, 9])).toBe(false);
    expect(ring.droppedFrames()).toBe(1);

    expect(Array.from(ring.popFrame(3) ?? [])).toEqual([1, 2, 3]);
    expect(ring.pushFrame([7, 8, 9])).toBe(true);
    expect(Array.from(ring.popFrame(3) ?? [])).toEqual([4, 5, 6]);
    expect(Array.from(ring.popFrame(3) ?? [])).toEqual([7, 8, 9]);
    expect(ring.popFrame(3)).toBeNull();
    expect(ring.stats()).toMatchObject({ capacity: 8, availableFloats: 0, droppedFrames: 1 });
  });

  it("shares a SharedArrayBuffer between producer and consumer without copying", () => {
    const shared = new SharedArrayBuffer(DspRingBuffer.byteLength(16));
    const producer = DspRingBuffer.fromSharedBuffer(shared, 16);
    const consumer = DspRingBuffer.fromSharedBuffer(shared, 16);
    const record = new Float32Array([0.5, 1.5, 2.5, 3.5]);
    expect(producer.pushFrame(record)).toBe(true);
    expect(consumer.availableFloats()).toBe(4);
    expect(Array.from(consumer.popFrame(4) ?? [])).toEqual([0.5, 1.5, 2.5, 3.5]);
    expect(producer.availableFloats()).toBe(0);
  });

  it("wraps records that straddle the end of the buffer", () => {
    const ring = new DspRingBuffer(6);
    expect(ring.pushFrame([1, 2])).toBe(true);
    expect(Array.from(ring.popFrame(2) ?? [])).toEqual([1, 2]);
    // write index is 2; a 5-float record wraps past capacity 6
    expect(ring.pushFrame([10, 11, 12, 13, 14])).toBe(true);
    expect(Array.from(ring.popFrame(5) ?? [])).toEqual([10, 11, 12, 13, 14]);
  });
});

describe("DSP analysis worklet code (W6)", () => {
  it("registers the analysis processor, loads WASM FFT and writes atomics ring records", () => {
    expect(dspWorkletCode).toContain(`registerProcessor('${DSP_WORKLET_NAME}'`);
    expect(dspWorkletCode).toContain("WebAssembly.instantiate(opts.wasmBytes");
    expect(dspWorkletCode).toContain("this.wasm.forward(");
    expect(dspWorkletCode).toContain("this.wasm.getMagnitude(");
    expect(dspWorkletCode).toContain("Atomics.store(this.header, 0, next)");
    expect(dspWorkletCode).toContain("outputChannel.set(inputChannel)");
    expect(dspWorkletCode).toContain("this.port.postMessage({ type: 'analysis'");
  });

  it("ships a usable WASM FFT binary at DEFAULT_DSP_WASM_URL", async () => {
    const path = fileURLToPath(DEFAULT_DSP_WASM_URL);
    const bytes = await readFile(path);
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: {
        abort: () => {
          throw new Error("abort");
        },
      },
    });
    const exports = instance.exports as unknown as {
      init(n: number): void;
      allocateF32(n: number): number;
      dataStartF32(ptr: number): number;
      forward(inputPtr: number, realPtr: number, imagPtr: number): void;
      getMagnitude(realPtr: number, imagPtr: number, magPtr: number): void;
      memory: WebAssembly.Memory;
    };
    exports.init(8);
    const inputPtr = exports.allocateF32(8);
    const realPtr = exports.allocateF32(8);
    const imagPtr = exports.allocateF32(8);
    const magPtr = exports.allocateF32(8);
    const input = new Float32Array(exports.memory.buffer, exports.dataStartF32(inputPtr), 8);
    input.set([1, 0, 0, 0, 0, 0, 0, 0]);
    exports.forward(inputPtr, realPtr, imagPtr);
    exports.getMagnitude(realPtr, imagPtr, magPtr);
    const magnitudes = new Float32Array(exports.memory.buffer, exports.dataStartF32(magPtr), 4);
    expect(Array.from(magnitudes)).toEqual([1, 1, 1, 1]);
  });

  it("loads both effects and DSP worklet modules through audioWorklet.addModule", async () => {
    const addModule = vi.fn(async (_url: string) => undefined);
    const context = { audioWorklet: { addModule } } as unknown as AudioContext;
    await loadEffectsWorklet(context);
    await loadDspWorklet(context);
    expect(addModule).toHaveBeenCalledTimes(2);
  });

  it("wires RealtimeAudioProcessor.initialize to the real worklet loader", async () => {
    const addModule = vi.fn(async (_url: string) => undefined);
    const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
    const context = {
      state: "running",
      destination: {},
      audioWorklet: { addModule },
      createGain: vi.fn(() => gain),
      close: vi.fn(async () => undefined),
    } as unknown as AudioContext;
    const processor = new RealtimeAudioProcessor(context);
    await processor.initialize(context);
    expect(addModule).toHaveBeenCalledTimes(2);
    expect(processor.isWorkletLoaded()).toBe(true);
    expect(processor.isDspWorkletLoaded()).toBe(true);
    expect(processor.getWorkletError()).toBeNull();
    await processor.dispose();
    expect(processor.isWorkletLoaded()).toBe(false);
    expect(processor.isDspWorkletLoaded()).toBe(false);
  });

  it("degrades to standard nodes when AudioWorklet is unavailable", async () => {
    const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
    const context = {
      state: "running",
      destination: {},
      createGain: vi.fn(() => gain),
      close: vi.fn(async () => undefined),
    } as unknown as AudioContext;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const processor = new RealtimeAudioProcessor(context);
    await expect(processor.initialize(context)).resolves.toBeUndefined();
    expect(processor.isWorkletLoaded()).toBe(false);
    expect(processor.getWorkletError()).toBeTruthy();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    await processor.dispose();
  });
});

describe("createDspAnalysisNode (W6)", () => {
  const originalAudioWorkletNode = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = originalAudioWorkletNode;
    globalThis.fetch = originalFetch;
  });

  it("passes WASM bytes and a SharedArrayBuffer ring buffer to the processor", async () => {
    const captured: Array<Record<string, unknown>> = [];
    class FakeAudioWorkletNode {
      port = { onmessage: null as null | ((event: MessageEvent) => void), postMessage: vi.fn() };
      disconnect = vi.fn();
      constructor(_context: unknown, _name: string, options: Record<string, unknown>) {
        captured.push(options);
      }
    }
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = FakeAudioWorkletNode;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    })) as unknown as typeof fetch;

    const tap = await createDspAnalysisNode({} as AudioContext, {
      fftSize: 2048,
      ringCapacity: 4096,
      wasmUrl: "https://local.test/fft.wasm",
    });
    const options = captured[0] as { processorOptions: Record<string, unknown> };
    expect(options.processorOptions.fftSize).toBe(2048);
    expect(options.processorOptions.wasmBytes).toBeInstanceOf(ArrayBuffer);
    expect(options.processorOptions.ringBuffer).toBeInstanceOf(SharedArrayBuffer);
    expect(tap.stats().fallbackMode).toBe("ring-buffer");

    // Play a synthetic record into the ring buffer and drain it on the main thread.
    const record = new Float32Array(1 + 1024);
    record[0] = 0.25;
    record[1] = 2;
    expect(tap.ringBuffer!.pushFrame(record)).toBe(true);
    const frames = tap.drain();
    expect(frames).toHaveLength(1);
    expect(frames[0].energy).toBeCloseTo(0.25);
    expect(frames[0].magnitudes).toHaveLength(1024);
    expect(frames[0].magnitudes[0]).toBe(2);
    expect(tap.stats().framesDrained).toBe(1);
    tap.dispose();
  });
});
