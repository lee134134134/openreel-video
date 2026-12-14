import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyLutToPixels, type LUTData } from "../../video/color-grading-engine";
import { initWasmColorGrade, WasmColorGrade } from "./index";

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  globalThis.fetch = (async (resource: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = resource instanceof URL ? resource : new URL(String(resource));
    if (url.protocol === "file:") return new Response(await readFile(url));
    return originalFetch(resource, init);
  }) as typeof fetch;
  expect(await initWasmColorGrade()).toBe(true);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function makeLut(size: number, intensity: number): LUTData {
  const data = new Uint8Array(size * size * size * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 37) % 256;
  return { data, size, intensity };
}

function makePixels(pixels: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(pixels * 4);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 53) % 256;
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return data;
}

describe("color grade wasm marshalling", () => {
  it("matches the JS trilinear LUT exactly", () => {
    const wasm = new WasmColorGrade();
    for (const intensity of [0, 0.5, 0.8, 1]) {
      const lut = makeLut(9, intensity);
      const source = makePixels(997);

      const expected = new Uint8ClampedArray(source);
      applyLutToPixels(expected, lut);

      const actual = new Uint8ClampedArray(source);
      expect(wasm.applyLut(actual, lut.data, lut.size, lut.intensity)).toBe(true);

      expect(Array.from(actual)).toEqual(Array.from(expected));
    }
  });
});
