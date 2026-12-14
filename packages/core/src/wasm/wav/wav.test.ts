import { readFile } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { getWavEncoder, initWasmWav } from "./index";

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

function signal(length: number, scale = 0.8): Float32Array {
  return new Float32Array(length).map((_, i) => Math.sin(i * 0.05) * scale);
}

describe("WAV wasm marshalling", () => {
  it("matches the JS fallback for mono, stereo, 24-bit and header", async () => {
    const encoder = getWavEncoder();
    const mono = signal(1024);
    const left = signal(1024);
    const right = signal(1024, 0.5);

    const monoJs = new Uint8Array(44 + mono.length * 2);
    encoder.writeWavHeader(monoJs, 1, 48000, 16, mono.length);
    encoder.encodeWav16Mono(mono, monoJs, 44);

    const stereoJs = new Uint8Array(44 + left.length * 4);
    encoder.writeWavHeader(stereoJs, 2, 48000, 16, left.length);
    encoder.encodeWav16Stereo(left, right, stereoJs, 44);

    const stereo24Js = new Uint8Array(44 + left.length * 6);
    encoder.writeWavHeader(stereo24Js, 2, 48000, 24, left.length);
    encoder.encodeWav24Stereo(left, right, stereo24Js, 44);

    installFileFetch();
    expect(await initWasmWav()).toBe(true);
    expect(await encoder.ensureWasm()).toBe(true);

    const monoWasm = new Uint8Array(monoJs.length);
    encoder.writeWavHeader(monoWasm, 1, 48000, 16, mono.length);
    encoder.encodeWav16Mono(mono, monoWasm, 44);

    const stereoWasm = new Uint8Array(stereoJs.length);
    encoder.writeWavHeader(stereoWasm, 2, 48000, 16, left.length);
    encoder.encodeWav16Stereo(left, right, stereoWasm, 44);

    const stereo24Wasm = new Uint8Array(stereo24Js.length);
    encoder.writeWavHeader(stereo24Wasm, 2, 48000, 24, left.length);
    encoder.encodeWav24Stereo(left, right, stereo24Wasm, 44);

    expect(monoWasm).toEqual(monoJs);
    expect(stereoWasm).toEqual(stereoJs);
    expect(stereo24Wasm).toEqual(stereo24Js);
  });
});
