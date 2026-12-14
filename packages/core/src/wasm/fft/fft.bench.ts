import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, bench, describe } from "vitest";
import { getWasmFFT, initWasmFFT } from "./index";

const SIZE = 2048;
const input = new Float32Array(SIZE);
for (let i = 0; i < SIZE; i += 1) {
  input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
}

// Node has no file:// fetch; the WASM loader uses fetch(new URL(..., import.meta.url)).
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  globalThis.fetch = (async (resource: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = resource instanceof URL ? resource : new URL(String(resource));
    if (url.protocol === "file:") {
      return new Response(await readFile(url));
    }
    return originalFetch(resource, init);
  }) as typeof fetch;
  const ok = await initWasmFFT();
  if (!ok) throw new Error("WASM FFT failed to load");
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("FFT (WASM)", () => {
  const fft = getWasmFFT(SIZE);
  const real = new Float32Array(SIZE);
  const imag = new Float32Array(SIZE);
  const magnitude = new Float32Array(SIZE / 2);

  bench("forward 2048", () => {
    fft.forward(input);
  });

  bench("forwardInto + magnitudeInto 2048", () => {
    fft.forwardInto(input, real, imag);
    fft.getMagnitudeInto(real, imag, magnitude);
  });

  bench("forward + magnitude 2048", () => {
    const { real, imag } = fft.forward(input);
    fft.getMagnitude(real, imag);
  });
});
