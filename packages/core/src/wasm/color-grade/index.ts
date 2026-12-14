import { createWasmArena, type ArenaSlot } from "../arena";

/**
 * Raw WebAssembly ABI: array parameters are pointers (i32) into linear
 * memory; `allocateU8` returns the array object and `dataStartU8` its payload.
 */
type RawColorGradeExports = {
  applyLut3D(
    dataPtr: number,
    lutPtr: number,
    lutSize: number,
    intensity: number,
  ): void;
  allocateU8(length: number): number;
  dataStartU8(arrayPtr: number): number;
  memory: WebAssembly.Memory;
};

type U8Arena = (length: number) => ArenaSlot<Uint8Array>;

let wasmModule: RawColorGradeExports | null = null;
let loadPromise: Promise<RawColorGradeExports | null> | null = null;

async function loadWasmModule(): Promise<RawColorGradeExports | null> {
  if (typeof WebAssembly === "undefined") {
    return null;
  }

  try {
    const wasmUrl = new URL("./build/color-grade.wasm", import.meta.url);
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

    return instance.exports as unknown as RawColorGradeExports;
  } catch {
    return null;
  }
}

export async function initWasmColorGrade(): Promise<boolean> {
  if (wasmModule) {
    return true;
  }

  if (!loadPromise) {
    loadPromise = loadWasmModule();
  }

  wasmModule = await loadPromise;
  return wasmModule !== null;
}

export function isWasmColorGradeAvailable(): boolean {
  return wasmModule !== null;
}

function createU8Arena(): U8Arena {
  return createWasmArena(
    wasmModule!.memory,
    (length) => wasmModule!.allocateU8(length),
    (arrayPtr) => wasmModule!.dataStartU8(arrayPtr),
    (buffer, dataPtr, length) => new Uint8Array(buffer, dataPtr, length),
  );
}

/** Marshalled 3D LUT application; returns false when WASM is not loaded. */
export class WasmColorGrade {
  private dataArena: U8Arena | null = null;
  private lutArena: U8Arena | null = null;

  applyLut(
    data: Uint8ClampedArray,
    lut: Uint8Array,
    lutSize: number,
    intensity: number,
  ): boolean {
    if (!wasmModule) return false;

    this.dataArena ??= createU8Arena();
    this.lutArena ??= createU8Arena();

    const dataSlot = this.dataArena(data.length);
    const lutSlot = this.lutArena(lut.length);
    dataSlot.view.set(data);
    lutSlot.view.set(lut);

    wasmModule.applyLut3D(dataSlot.ptr, lutSlot.ptr, lutSize, intensity);
    data.set(dataSlot.view);
    return true;
  }
}
