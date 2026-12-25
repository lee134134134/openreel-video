import type { Effect } from "../types/timeline";
import type { ColorGradingParams } from "./unified-effects-processor";

/** G3 capability tiers, highest first. */
export type EffectsBackendTier = "webgpu" | "webgl2" | "cpu";

export interface EffectsBackendCapabilities {
  webgpu?: boolean;
  webgl2?: boolean;
  /** CPU is always available; kept optional for symmetry with probes. */
  cpu?: boolean;
}

export interface NormalizedEffectParams {
  brightness: number;
  contrast: number;
  saturation: number;
  hueDegrees: number;
  blurPx: number;
  grayscale: number;
  sepia: number;
  invert: number;
  temperature: number;
  tint: number;
  shadows: number;
  highlights: number;
}

/** Pick the best available backend: WebGPU → WebGL2 → CPU. */
export function selectEffectsBackend(
  capabilities: EffectsBackendCapabilities,
): EffectsBackendTier {
  if (capabilities.webgpu) return "webgpu";
  if (capabilities.webgl2) return "webgl2";
  return "cpu";
}

/** Probe the current runtime capabilities (safe in Node/worker tests). */
export function probeEffectsBackendCapabilities(): EffectsBackendCapabilities {
  const gpu =
    typeof navigator !== "undefined" &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu);
  let webgl2 = false;
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(1, 1);
      webgl2 = Boolean(canvas.getContext("webgl2"));
    } else if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      webgl2 = Boolean(canvas.getContext("webgl2"));
    }
  } catch {
    webgl2 = false;
  }
  return { webgpu: gpu, webgl2, cpu: true };
}

/**
 * One parameter mapping shared by WebGPU compute, WebGL2 and CPU/CSS backends
 * so an effect renders with the same numeric values on every tier.
 * Effect `value` convention matches timeline: brightness/contrast/saturation
 * are offsets where 0 is neutral, blur uses radius px, hue uses 0..1 turns.
 */
export function normalizeEffectParams(
  effects: Effect[],
  colorGrading?: ColorGradingParams,
): NormalizedEffectParams {
  const result: NormalizedEffectParams = {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    hueDegrees: 0,
    blurPx: 0,
    grayscale: 0,
    sepia: 0,
    invert: 0,
    temperature: 0,
    tint: 0,
    shadows: 0,
    highlights: 0,
  };
  for (const effect of effects) {
    if (!effect.enabled) continue;
    const params = effect.params as Record<string, number>;
    switch (effect.type) {
      case "brightness":
        result.brightness += params.value ?? 0;
        break;
      case "contrast":
        result.contrast += params.value ?? 0;
        break;
      case "saturation":
        result.saturation += params.value ?? 0;
        break;
      case "blur":
        result.blurPx += params.radius ?? params.value ?? 0;
        break;
      case "hue":
        result.hueDegrees += (params.value ?? 0) * 360;
        break;
      case "grayscale":
        result.grayscale = Math.min(1, Math.max(0, params.value ?? 1));
        break;
      case "sepia":
        result.sepia = Math.min(1, Math.max(0, params.value ?? 1));
        break;
      case "invert":
        result.invert = Math.min(1, Math.max(0, params.value ?? 1));
        break;
      default:
        break;
    }
  }
  if (colorGrading) {
    result.brightness += colorGrading.brightness ?? 0;
    result.contrast += colorGrading.contrast ?? 0;
    result.saturation += colorGrading.saturation ?? 0;
    result.temperature += colorGrading.temperature ?? 0;
    result.tint += colorGrading.tint ?? 0;
    result.shadows += colorGrading.shadows ?? 0;
    result.highlights += colorGrading.highlights ?? 0;
  }
  return result;
}

/** Clamp normalized params into WebGL2 CSS-filter units for parity checks. */
export function normalizedToCssFilter(params: NormalizedEffectParams): string {
  const filters: string[] = [];
  const pushNeutral = (name: string, neutral: number, value: number) => {
    if (Math.abs(value - neutral) > 1e-6) filters.push(`${name}(${Number(value.toFixed(4))})`);
  };
  if (params.brightness !== 0) filters.push(`brightness(${1 + params.brightness})`);
  if (params.contrast !== 0) filters.push(`contrast(${1 + params.contrast})`);
  if (params.saturation !== 0) filters.push(`saturate(${1 + params.saturation})`);
  if (params.hueDegrees !== 0) filters.push(`hue-rotate(${params.hueDegrees}deg)`);
  if (params.blurPx > 0) filters.push(`blur(${params.blurPx}px)`);
  pushNeutral("grayscale", 0, params.grayscale);
  pushNeutral("sepia", 0, params.sepia);
  pushNeutral("invert", 0, params.invert);
  return filters.join(" ");
}
