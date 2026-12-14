import { createWasmArena } from "../arena";

/**
 * Raw WebAssembly ABI: array parameters are pointers (i32) into linear
 * memory. Passing JS arrays directly coerces them to pointer 0 and silently
 * produces empty results.
 */
type RawBeatExports = {
  computeRMSEnergies(
    samplesPtr: number,
    windowSize: number,
    hopSize: number,
    energiesPtr: number,
  ): void;
  smoothArray(inputPtr: number, outputPtr: number, windowSize: number): void;
  calculateMedian(arrPtr: number): number;
  findPeaks(
    energiesPtr: number,
    threshold: number,
    minDistance: number,
    peaksPtr: number,
  ): number;
  calculateMean(arrPtr: number): number;
  calculateStdDev(arrPtr: number, mean: number): number;
  allocateF32(length: number): number;
  allocateI32(length: number): number;
  dataStartF32(arrayPtr: number): number;
  dataStartI32(arrayPtr: number): number;
  memory: WebAssembly.Memory;
};

let wasmModule: RawBeatExports | null = null;
let loadPromise: Promise<RawBeatExports | null> | null = null;
let arenas: BeatArenas | null = null;

class BeatArenas {
  readonly f32A = createWasmArena(
    wasmModule!.memory,
    (length) => wasmModule!.allocateF32(length),
    (arrayPtr) => wasmModule!.dataStartF32(arrayPtr),
    (buffer, dataPtr, length) => new Float32Array(buffer, dataPtr, length),
  );
  readonly f32B = createWasmArena(
    wasmModule!.memory,
    (length) => wasmModule!.allocateF32(length),
    (arrayPtr) => wasmModule!.dataStartF32(arrayPtr),
    (buffer, dataPtr, length) => new Float32Array(buffer, dataPtr, length),
  );
  readonly i32A = createWasmArena(
    wasmModule!.memory,
    (length) => wasmModule!.allocateI32(length),
    (arrayPtr) => wasmModule!.dataStartI32(arrayPtr),
    (buffer, dataPtr, length) => new Int32Array(buffer, dataPtr, length),
  );
}

async function loadWasmModule(): Promise<RawBeatExports | null> {
  if (typeof WebAssembly === "undefined") {
    return null;
  }

  try {
    const wasmUrl = new URL("./build/beat.wasm", import.meta.url);
    const response = await fetch(wasmUrl);
    if (!response.ok) {
      return null;
    }

    const wasmBytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        abort: () => {
          throw new Error("WASM abort");
        },
      },
    });

    return instance.exports as unknown as RawBeatExports;
  } catch {
    return null;
  }
}

export async function initWasmBeatDetection(): Promise<boolean> {
  if (wasmModule) {
    return true;
  }

  if (!loadPromise) {
    loadPromise = loadWasmModule();
  }

  wasmModule = await loadPromise;
  if (wasmModule) {
    arenas = new BeatArenas();
  }
  return wasmModule !== null;
}

export function isWasmBeatDetectionAvailable(): boolean {
  return wasmModule !== null;
}

function jsComputeRMSEnergies(
  samples: Float32Array,
  windowSize: number,
  hopSize: number,
  energies: Float32Array,
): void {
  const numSamples = samples.length;
  const numFrames = energies.length;
  const invWindow = 1.0 / windowSize;

  for (let frame = 0; frame < numFrames; frame++) {
    const start = frame * hopSize;
    let sum = 0.0;

    for (let i = 0; i < windowSize && start + i < numSamples; i++) {
      const s = samples[start + i];
      sum += s * s;
    }

    energies[frame] = Math.sqrt(sum * invWindow);
  }
}

function jsSmoothArray(
  input: Float32Array,
  output: Float32Array,
  windowSize: number,
): void {
  const len = input.length;
  const halfWindow = windowSize >> 1;
  const invWindow = 1.0 / windowSize;

  for (let i = 0; i < len; i++) {
    let sum = 0.0;
    const start = i - halfWindow;
    const end = i + halfWindow + 1;

    for (let j = start; j < end; j++) {
      const idx = Math.max(0, Math.min(len - 1, j));
      sum += input[idx];
    }

    output[i] = sum * invWindow;
  }
}

function jsCalculateMedian(arr: Float32Array): number {
  if (arr.length === 0) return 0;

  const sorted = Float32Array.from(arr).sort((a, b) => a - b);
  const mid = arr.length >> 1;

  if ((arr.length & 1) === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function jsFindPeaks(
  energies: Float32Array,
  threshold: number,
  minDistance: number,
  peaks: Int32Array,
): number {
  const len = energies.length;
  let peakCount = 0;
  let lastPeak = -minDistance;

  for (let i = 1; i < len - 1; i++) {
    const curr = energies[i];
    const prev = energies[i - 1];
    const next = energies[i + 1];

    if (curr > prev && curr > next && curr > threshold) {
      if (i - lastPeak >= minDistance) {
        if (peakCount < peaks.length) {
          peaks[peakCount] = i;
          peakCount++;
          lastPeak = i;
        }
      }
    }
  }

  return peakCount;
}

function jsCalculateMean(arr: Float32Array): number {
  if (arr.length === 0) return 0;

  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
  }
  return sum / arr.length;
}

function jsCalculateStdDev(arr: Float32Array, mean: number): number {
  if (arr.length === 0) return 0;

  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) {
    const diff = arr[i] - mean;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / arr.length);
}

export class BeatDetectionProcessor {
  private useWasm: boolean;

  constructor() {
    this.useWasm = wasmModule !== null;
  }

  async ensureWasm(): Promise<boolean> {
    if (this.useWasm) {
      return true;
    }

    const available = await initWasmBeatDetection();
    if (available) {
      this.useWasm = true;
    }
    return this.useWasm;
  }

  computeRMSEnergies(
    samples: Float32Array,
    windowSize: number,
    hopSize: number,
    energies: Float32Array,
  ): void {
    if (this.useWasm && wasmModule && arenas) {
      const samplesSlot = arenas.f32A(samples.length);
      const energiesSlot = arenas.f32B(energies.length);
      samplesSlot.view.set(samples);
      wasmModule.computeRMSEnergies(
        samplesSlot.ptr,
        windowSize,
        hopSize,
        energiesSlot.ptr,
      );
      energies.set(energiesSlot.view);
    } else {
      jsComputeRMSEnergies(samples, windowSize, hopSize, energies);
    }
  }

  smoothArray(
    input: Float32Array,
    output: Float32Array,
    windowSize: number,
  ): void {
    if (this.useWasm && wasmModule && arenas) {
      const inputSlot = arenas.f32A(input.length);
      const outputSlot = arenas.f32B(output.length);
      inputSlot.view.set(input);
      wasmModule.smoothArray(inputSlot.ptr, outputSlot.ptr, windowSize);
      output.set(outputSlot.view);
    } else {
      jsSmoothArray(input, output, windowSize);
    }
  }

  calculateMedian(arr: Float32Array): number {
    if (this.useWasm && wasmModule && arenas) {
      const slot = arenas.f32A(arr.length);
      slot.view.set(arr);
      return wasmModule.calculateMedian(slot.ptr);
    }
    return jsCalculateMedian(arr);
  }

  findPeaks(
    energies: Float32Array,
    threshold: number,
    minDistance: number,
    peaks: Int32Array,
  ): number {
    if (this.useWasm && wasmModule && arenas) {
      const energiesSlot = arenas.f32A(energies.length);
      const peaksSlot = arenas.i32A(peaks.length);
      energiesSlot.view.set(energies);
      const count = wasmModule.findPeaks(
        energiesSlot.ptr,
        threshold,
        minDistance,
        peaksSlot.ptr,
      );
      peaks.set(peaksSlot.view);
      return count;
    }
    return jsFindPeaks(energies, threshold, minDistance, peaks);
  }

  calculateMean(arr: Float32Array): number {
    if (this.useWasm && wasmModule && arenas) {
      const slot = arenas.f32A(arr.length);
      slot.view.set(arr);
      return wasmModule.calculateMean(slot.ptr);
    }
    return jsCalculateMean(arr);
  }

  calculateStdDev(arr: Float32Array, mean: number): number {
    if (this.useWasm && wasmModule && arenas) {
      const slot = arenas.f32A(arr.length);
      slot.view.set(arr);
      return wasmModule.calculateStdDev(slot.ptr, mean);
    }
    return jsCalculateStdDev(arr, mean);
  }
}

let cachedProcessor: BeatDetectionProcessor | null = null;

export function getBeatDetectionProcessor(): BeatDetectionProcessor {
  if (!cachedProcessor) {
    cachedProcessor = new BeatDetectionProcessor();
  }
  return cachedProcessor;
}

export async function preloadWasmBeatDetection(): Promise<BeatDetectionProcessor> {
  const processor = getBeatDetectionProcessor();
  await processor.ensureWasm();
  return processor;
}
