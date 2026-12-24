import { initWasmFFT, isWasmFFTAvailable } from "./fft";
import { initWasmWav, isWasmWavAvailable } from "./wav";
import { initWasmBeatDetection, isWasmBeatDetectionAvailable } from "./beat-detection";

export { WasmFFT, getWasmFFT, preloadWasmFFT, initWasmFFT, isWasmFFTAvailable } from "./fft";
export { WavEncoder, getWavEncoder, preloadWasmWav, initWasmWav, isWasmWavAvailable } from "./wav";
export {
  BeatDetectionProcessor,
  getBeatDetectionProcessor,
  preloadWasmBeatDetection,
  initWasmBeatDetection,
  isWasmBeatDetectionAvailable,
} from "./beat-detection";

export type WasmModuleStatus = {
  fft: "loading" | "ready" | "unavailable";
  wav: "loading" | "ready" | "unavailable";
  beatDetection: "loading" | "ready" | "unavailable";
};

export function getWasmModuleStatus(): WasmModuleStatus {
  return {
    fft: isWasmFFTAvailable() ? "ready" : "unavailable",
    wav: isWasmWavAvailable() ? "ready" : "unavailable",
    beatDetection: isWasmBeatDetectionAvailable() ? "ready" : "unavailable",
  };
}

export async function preloadAllWasmModules(): Promise<WasmModuleStatus> {
  const results = await Promise.allSettled([
    initWasmFFT(),
    initWasmWav(),
    initWasmBeatDetection(),
  ]);

  return {
    fft: results[0].status === "fulfilled" && results[0].value ? "ready" : "unavailable",
    wav: results[1].status === "fulfilled" && results[1].value ? "ready" : "unavailable",
    beatDetection: results[2].status === "fulfilled" && results[2].value ? "ready" : "unavailable",
  };
}

export interface WasmPreloadOptions {
  /** Fallback delay when `requestIdleCallback` is unavailable (ms). */
  delayMs?: number;
  /** Maximum wait passed to `requestIdleCallback` (ms). */
  timeoutMs?: number;
  /** Injectable preloader (mainly for tests). */
  preload?: () => Promise<WasmModuleStatus>;
  /** Called when preloading fails; failures never block the app. */
  onError?: (error: unknown) => void;
}

/**
 * Warm up WASM modules after first paint / during idle time. Uses
 * `requestIdleCallback` when available, otherwise a delayed timer so module
 * compilation never competes with the first frame. Returns a cancel function.
 */
export function scheduleWasmPreload(options: WasmPreloadOptions = {}): () => void {
  let cancelled = false;
  let handle: ReturnType<typeof setTimeout> | number | null = null;
  const run = () => {
    if (cancelled) return;
    const preloader = options.preload ?? preloadAllWasmModules;
    void Promise.resolve()
      .then(preloader)
      .catch((error: unknown) => {
        if (options.onError) options.onError(error);
        else console.warn("[wasm] idle preload failed:", error);
      });
  };
  const idle = (
    globalThis as {
      requestIdleCallback?: (callback: () => void, idleOptions?: { timeout?: number }) => number;
    }
  ).requestIdleCallback;
  if (typeof idle === "function") {
    handle = idle(run, { timeout: options.timeoutMs ?? 2_000 });
  } else {
    handle = setTimeout(run, options.delayMs ?? 1_200);
    (handle as unknown as { unref?: () => void }).unref?.();
  }
  return () => {
    cancelled = true;
    if (handle === null) return;
    const cancelIdle = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    if (typeof cancelIdle === "function") cancelIdle(handle as number);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
    handle = null;
  };
}

export function isWebAssemblySupported(): boolean {
  return typeof WebAssembly !== "undefined" && typeof WebAssembly.instantiate === "function";
}
