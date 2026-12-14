import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFT } from "../../audio/fft";
import { getWasmFFT, initWasmFFT } from "./index";

const SIZE = 64;
const originalFetch = globalThis.fetch;

// Node has no file:// fetch; the WASM loader uses fetch(new URL(..., import.meta.url)).
beforeAll(async () => {
  globalThis.fetch = (async (resource: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = resource instanceof URL ? resource : new URL(String(resource));
    if (url.protocol === "file:") return new Response(await readFile(url));
    return originalFetch(resource, init);
  }) as typeof fetch;
  expect(await initWasmFFT()).toBe(true);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function signal(size: number): Float32Array {
  return new Float32Array(size).map((_, i) => Math.sin(i * 0.3) + 0.5 * Math.cos(i * 0.11));
}

describe("WasmFFT marshalling", () => {
  it("matches the JS FFT forward output", () => {
    const js = new FFT(SIZE);
    const wasm = getWasmFFT(SIZE);
    const input = signal(SIZE);

    const expected = js.forward(input);
    const actual = wasm.forward(input);

    for (let i = 0; i < SIZE; i += 1) {
      expect(actual.real[i]).toBeCloseTo(expected.real[i], 3);
      expect(actual.imag[i]).toBeCloseTo(expected.imag[i], 3);
    }
  });

  it("matches the JS FFT magnitude spectrum", () => {
    const js = new FFT(SIZE);
    const wasm = getWasmFFT(SIZE);
    const input = signal(SIZE);

    const { real, imag } = js.forward(input);
    const expected = js.getMagnitude(real, imag);
    const actual = wasm.getMagnitude(real, imag);

    for (let i = 0; i < SIZE / 2; i += 1) {
      expect(actual[i]).toBeCloseTo(expected[i], 3);
    }
  });

  it("matches the JS Hann window", () => {
    const js = new FFT(SIZE);
    const wasm = getWasmFFT(SIZE);
    const input = signal(SIZE);
    const expected = js.applyHannWindow(input);
    const actual = wasm.applyHannWindow(input);
    for (let i = 0; i < SIZE; i += 1) {
      expect(actual[i]).toBeCloseTo(expected[i], 4);
    }
  });
});
