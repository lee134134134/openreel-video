import { readFile } from "node:fs/promises";
import { beforeAll, bench, describe } from "vitest";
import { applyLutToPixels, type LUTData } from "../../video/color-grading-engine";
import { initWasmColorGrade, WasmColorGrade } from "./index";

const PIXELS = 1920 * 1080;
const LUT_SIZE = 33;

function makeLut(): LUTData {
  const data = new Uint8Array(LUT_SIZE * LUT_SIZE * LUT_SIZE * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 37) % 256;
  return { data, size: LUT_SIZE, intensity: 0.8 };
}

const lut = makeLut();
const source = new Uint8ClampedArray(PIXELS * 4);
for (let i = 0; i < source.length; i += 1) source[i] = (i * 53) % 256;

beforeAll(async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (resource: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = resource instanceof URL ? resource : new URL(String(resource));
    if (url.protocol === "file:") return new Response(await readFile(url));
    return originalFetch(resource, init);
  }) as typeof fetch;
  const ok = await initWasmColorGrade();
  if (!ok) throw new Error("color grade wasm failed to load");
});

describe("3D LUT 1080p", () => {
  const wasm = new WasmColorGrade();

  bench("JS", () => {
    const data = new Uint8ClampedArray(source);
    applyLutToPixels(data, lut);
  });

  bench("WASM", () => {
    const data = new Uint8ClampedArray(source);
    wasm.applyLut(data, lut.data, lut.size, lut.intensity);
  });
});
