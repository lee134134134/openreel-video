import { FFT as JsFFT } from "../../audio/fft";
import { createWasmArena, type ArenaSlot } from "../arena";

/**
 * Raw WebAssembly ABI: AssemblyScript array parameters and returns are
 * pointers (i32) into linear memory, never JS arrays. The JS wrapper must
 * allocate, copy in, call, and copy out. Passing JS arrays straight to the
 * exports silently coerces them to pointer 0, which is why the previous
 * bridge produced zeroed output.
 */
type RawFftExports = {
  init(size: number): void;
  getSize(): number;
  forward(inputPtr: number, realPtr: number, imagPtr: number): void;
  inverse(realPtr: number, imagPtr: number, outputPtr: number): void;
  getMagnitude(realPtr: number, imagPtr: number, magnitudePtr: number): void;
  getMagnitudeAndPhase(
    realPtr: number,
    imagPtr: number,
    magnitudesPtr: number,
    phasesPtr: number,
  ): void;
  fromMagnitudeAndPhase(
    magnitudesPtr: number,
    phasesPtr: number,
    realPtr: number,
    imagPtr: number,
  ): void;
  applyHannWindow(inputPtr: number, outputPtr: number): void;
  allocateF32(length: number): number;
  allocateU32(length: number): number;
  dataStartF32(arrayPtr: number): number;
  memory: WebAssembly.Memory;
};

let wasmModule: RawFftExports | null = null;
let arenas: F32Arenas | null = null;
let loadPromise: Promise<RawFftExports | null> | null = null;
let currentWasmSize = 0;

type F32Arena = (length: number) => ArenaSlot<Float32Array>;

class F32Arenas {
  readonly input: F32Arena;
  readonly real: F32Arena;
  readonly imag: F32Arena;
  readonly magnitudes: F32Arena;
  readonly phases: F32Arena;
  readonly output: F32Arena;
  readonly auxIn: F32Arena;
  readonly auxOut: F32Arena;

  constructor(wasm: RawFftExports) {
    const create = (): F32Arena =>
      createWasmArena(
        wasm.memory,
        (length) => wasm.allocateF32(length),
        (arrayPtr) => wasm.dataStartF32(arrayPtr),
        (buffer, dataPtr, length) => new Float32Array(buffer, dataPtr, length),
      );
    this.input = create();
    this.real = create();
    this.imag = create();
    this.magnitudes = create();
    this.phases = create();
    this.output = create();
    this.auxIn = create();
    this.auxOut = create();
  }

  resolve(length: number, targets: F32Arena[]): ArenaSlot<Float32Array>[] {
    return targets.map((arena) => arena(length));
  }
}

async function loadWasmModule(): Promise<RawFftExports | null> {
  if (typeof WebAssembly === "undefined") {
    return null;
  }

  try {
    const wasmUrl = new URL("./build/fft.wasm", import.meta.url);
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

    return instance.exports as unknown as RawFftExports;
  } catch {
    return null;
  }
}

export async function initWasmFFT(): Promise<boolean> {
  if (wasmModule) {
    return true;
  }

  if (!loadPromise) {
    loadPromise = loadWasmModule();
  }

  wasmModule = await loadPromise;
  if (wasmModule) {
    arenas = new F32Arenas(wasmModule);
  }
  return wasmModule !== null;
}

export function isWasmFFTAvailable(): boolean {
  return wasmModule !== null;
}

export class WasmFFT {
  private readonly size: number;
  private readonly jsFFT: JsFFT;
  private useWasm: boolean;

  private real: Float32Array;
  private imag: Float32Array;

  constructor(size: number) {
    if (size <= 0 || (size & (size - 1)) !== 0) {
      throw new Error("FFT size must be a power of 2");
    }

    this.size = size;
    this.jsFFT = new JsFFT(size);
    this.useWasm = false;
    this.real = new Float32Array(size);
    this.imag = new Float32Array(size);

    if (wasmModule && currentWasmSize !== size) {
      wasmModule.init(size);
      currentWasmSize = size;
    }
    if (wasmModule) this.useWasm = true;
  }

  async ensureWasm(): Promise<boolean> {
    if (this.useWasm) {
      return true;
    }

    const available = await initWasmFFT();
    if (available && wasmModule) {
      if (currentWasmSize !== this.size) {
        wasmModule.init(this.size);
        currentWasmSize = this.size;
      }
      this.useWasm = true;
    }
    return this.useWasm;
  }

  getSize(): number {
    return this.size;
  }

  private ensureWasmSize(): void {
    if (wasmModule && currentWasmSize !== this.size) {
      wasmModule.init(this.size);
      currentWasmSize = this.size;
    }
  }

  forward(input: Float32Array): { real: Float32Array; imag: Float32Array } {
    if (this.useWasm && wasmModule && arenas) {
      this.forwardInto(input, this.real, this.imag);
      return { real: this.real.slice(), imag: this.imag.slice() };
    }
    return this.jsFFT.forward(input);
  }

  /**
   * Allocation-free at the wasm level: one copy in, one copy out per buffer.
   * Caller-owned buffers stay valid across calls.
   */
  forwardInto(input: Float32Array, real: Float32Array, imag: Float32Array): void {
    if (this.useWasm && wasmModule && arenas) {
      this.ensureWasmSize();
      const [inSlot, realSlot, imagSlot] = arenas.resolve(this.size, [
        arenas.input,
        arenas.real,
        arenas.imag,
      ]);
      inSlot.view.set(input.subarray(0, this.size));
      wasmModule.forward(inSlot.ptr, realSlot.ptr, imagSlot.ptr);
      real.set(realSlot.view);
      imag.set(imagSlot.view);
      return;
    }
    this.jsFFT.forwardInto(input, real, imag);
  }

  inverse(real: Float32Array, imag: Float32Array): Float32Array {
    const output = new Float32Array(this.size);
    this.inverseInto(real, imag, output);
    return output;
  }

  /** Allocation-free inverse transform into caller buffer. */
  inverseInto(real: Float32Array, imag: Float32Array, output: Float32Array): void {
    if (this.useWasm && wasmModule && arenas) {
      this.ensureWasmSize();
      const [realSlot, imagSlot, outSlot] = arenas.resolve(this.size, [
        arenas.real,
        arenas.imag,
        arenas.output,
      ]);
      realSlot.view.set(real.subarray(0, this.size));
      imagSlot.view.set(imag.subarray(0, this.size));
      wasmModule.inverse(realSlot.ptr, imagSlot.ptr, outSlot.ptr);
      output.set(outSlot.view.subarray(0, this.size));
      return;
    }
    this.jsFFT.inverseInto(real, imag, output);
  }

  getMagnitude(real: Float32Array, imag: Float32Array): Float32Array {
    const magnitude = new Float32Array(this.size / 2);
    this.getMagnitudeInto(real, imag, magnitude);
    return magnitude;
  }

  /** Allocation-free magnitude: writes the half-spectrum into `out`. */
  getMagnitudeInto(real: Float32Array, imag: Float32Array, out: Float32Array): void {
    if (this.useWasm && wasmModule && arenas) {
      this.ensureWasmSize();
      const half = this.size / 2;
      const [realSlot, imagSlot, magSlot] = arenas.resolve(this.size, [
        arenas.real,
        arenas.imag,
        arenas.magnitudes,
      ]);
      realSlot.view.set(real.subarray(0, this.size));
      imagSlot.view.set(imag.subarray(0, this.size));
      wasmModule.getMagnitude(realSlot.ptr, imagSlot.ptr, magSlot.ptr);
      out.set(magSlot.view.subarray(0, half));
      return;
    }
    this.jsFFT.getMagnitudeInto(real, imag, out);
  }

  getPower(real: Float32Array, imag: Float32Array): Float32Array {
    return this.jsFFT.getPower(real, imag);
  }

  getMagnitudeAndPhase(
    real: Float32Array,
    imag: Float32Array,
  ): { magnitudes: Float32Array; phases: Float32Array } {
    const half = this.size / 2;
    const magnitudes = new Float32Array(half);
    const phases = new Float32Array(half);
    this.getMagnitudeAndPhaseInto(real, imag, magnitudes, phases);
    return { magnitudes, phases };
  }

  /** Allocation-free magnitude + phase into caller buffers. */
  getMagnitudeAndPhaseInto(
    real: Float32Array,
    imag: Float32Array,
    magnitudes: Float32Array,
    phases: Float32Array,
  ): void {
    if (this.useWasm && wasmModule && arenas) {
      this.ensureWasmSize();
      const half = this.size / 2;
      const [realSlot, imagSlot, magSlot, phaseSlot] = arenas.resolve(this.size, [
        arenas.real,
        arenas.imag,
        arenas.magnitudes,
        arenas.phases,
      ]);
      realSlot.view.set(real.subarray(0, this.size));
      imagSlot.view.set(imag.subarray(0, this.size));
      wasmModule.getMagnitudeAndPhase(realSlot.ptr, imagSlot.ptr, magSlot.ptr, phaseSlot.ptr);
      magnitudes.set(magSlot.view.subarray(0, half));
      phases.set(phaseSlot.view.subarray(0, half));
      return;
    }
    this.jsFFT.getMagnitudeAndPhaseInto(real, imag, magnitudes, phases);
  }

  fromMagnitudeAndPhase(
    magnitudes: Float32Array,
    phases: Float32Array,
  ): { real: Float32Array; imag: Float32Array } {
    const real = new Float32Array(this.size);
    const imag = new Float32Array(this.size);
    this.fromMagnitudeAndPhaseInto(magnitudes, phases, real, imag);
    return { real, imag };
  }

  /** Allocation-free Hermitian reconstruction into caller buffers. */
  fromMagnitudeAndPhaseInto(
    magnitudes: Float32Array,
    phases: Float32Array,
    real: Float32Array,
    imag: Float32Array,
  ): void {
    if (this.useWasm && wasmModule && arenas) {
      this.ensureWasmSize();
      const half = this.size / 2;
      const [magSlot, phaseSlot, realSlot, imagSlot] = arenas.resolve(half, [
        arenas.magnitudes,
        arenas.phases,
        arenas.real,
        arenas.imag,
      ]);
      magSlot.view.set(magnitudes.subarray(0, half));
      phaseSlot.view.set(phases.subarray(0, half));
      wasmModule.fromMagnitudeAndPhase(magSlot.ptr, phaseSlot.ptr, realSlot.ptr, imagSlot.ptr);
      real.set(realSlot.view.subarray(0, this.size));
      imag.set(imagSlot.view.subarray(0, this.size));
      return;
    }
    this.jsFFT.fromMagnitudeAndPhaseInto(magnitudes, phases, real, imag);
  }

  applyHannWindow(data: Float32Array): Float32Array {
    if (this.useWasm && wasmModule && arenas) {
      const output = new Float32Array(data.length);
      const [inSlot, outSlot] = arenas.resolve(data.length, [arenas.auxIn, arenas.auxOut]);
      inSlot.view.set(data);
      wasmModule.applyHannWindow(inSlot.ptr, outSlot.ptr);
      output.set(outSlot.view);
      return output;
    }
    return this.jsFFT.applyHannWindow(data);
  }

  applySynthesisWindow(data: Float32Array): Float32Array {
    const output = new Float32Array(data.length);
    this.applySynthesisWindowInto(data, output);
    return output;
  }

  applySynthesisWindowInto(data: Float32Array, output: Float32Array): void {
    this.jsFFT.applySynthesisWindowInto(data, output);
  }
}

let cachedWasmFFT: WasmFFT | null = null;
let cachedWasmFFTSize = 0;

export function getWasmFFT(size: number): WasmFFT {
  if (cachedWasmFFT && cachedWasmFFTSize === size) {
    return cachedWasmFFT;
  }
  cachedWasmFFT = new WasmFFT(size);
  cachedWasmFFTSize = size;
  return cachedWasmFFT;
}

export async function preloadWasmFFT(size: number): Promise<WasmFFT> {
  const fft = getWasmFFT(size);
  await fft.ensureWasm();
  return fft;
}
