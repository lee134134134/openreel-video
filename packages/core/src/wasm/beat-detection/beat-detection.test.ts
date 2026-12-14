import { readFile } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { BeatDetectionProcessor, initWasmBeatDetection } from "./index";

const originalFetch = globalThis.fetch;

function installFileFetch(): void {
  globalThis.fetch = (async (resource: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = resource instanceof URL ? resource : new URL(String(resource));
    if (url.protocol === "file:") return new Response(await readFile(url));
    return originalFetch(resource, init);
  }) as typeof fetch;
}

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-4): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i += 1) {
    expect(Math.abs(actual[i] - expected[i])).toBeLessThanOrEqual(tolerance);
  }
}

describe("beat detection wasm marshalling", () => {
  it("matches the JS fallback", async () => {
    const processor = new BeatDetectionProcessor();
    const samples = new Float32Array(4096).map(
      (_, i) => Math.sin(i * 0.02) * (0.5 + 0.5 * Math.sin(i * 0.001)),
    );

    const energiesJs = new Float32Array(256);
    processor.computeRMSEnergies(samples, 512, 128, energiesJs);
    const smoothJs = new Float32Array(energiesJs.length);
    processor.smoothArray(energiesJs, smoothJs, 5);
    const medianJs = processor.calculateMedian(energiesJs);
    const meanJs = processor.calculateMean(energiesJs);
    const stdJs = processor.calculateStdDev(energiesJs, meanJs);
    const peaksJs = new Int32Array(32);
    const countJs = processor.findPeaks(energiesJs, 0.1, 5, peaksJs);

    installFileFetch();
    expect(await initWasmBeatDetection()).toBe(true);
    expect(await processor.ensureWasm()).toBe(true);

    const energiesWasm = new Float32Array(256);
    processor.computeRMSEnergies(samples, 512, 128, energiesWasm);
    const smoothWasm = new Float32Array(energiesWasm.length);
    processor.smoothArray(energiesWasm, smoothWasm, 5);
    const medianWasm = processor.calculateMedian(energiesWasm);
    const meanWasm = processor.calculateMean(energiesWasm);
    const stdWasm = processor.calculateStdDev(energiesWasm, meanWasm);
    const peaksWasm = new Int32Array(32);
    const countWasm = processor.findPeaks(energiesWasm, 0.1, 5, peaksWasm);

    expectClose(energiesWasm, energiesJs);
    expectClose(smoothWasm, smoothJs);
    expect(medianWasm).toBeCloseTo(medianJs, 4);
    expect(meanWasm).toBeCloseTo(meanJs, 4);
    expect(stdWasm).toBeCloseTo(stdJs, 4);
    expect(countWasm).toBe(countJs);
    expect(Array.from(peaksWasm.subarray(0, countWasm))).toEqual(
      Array.from(peaksJs.subarray(0, countJs)),
    );
  });
});
