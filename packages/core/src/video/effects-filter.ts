import type { Effect } from "../types/timeline";
import type { ColorGradingParams } from "./unified-effects-processor";

/**
 * Single source of truth for mapping timeline effect params to CSS filter
 * syntax. Shared by the main-thread Canvas2D fallback, the OffscreenCanvas
 * effects worker (W3) and the unified effects processor so all three backends
 * receive identical parameters (G3 parameter parity).
 */
export function buildEffectFilterString(
  effects: Effect[],
  colorGrading?: ColorGradingParams,
): string {
  const filters: string[] = [];
  for (const effect of effects) {
    if (!effect.enabled) continue;
    const params = effect.params as Record<string, number>;
    switch (effect.type) {
      case "brightness": {
        const brightness = 1 + (params.value ?? 0);
        filters.push(`brightness(${brightness})`);
        break;
      }
      case "contrast": {
        const contrast = 1 + (params.value ?? 0);
        filters.push(`contrast(${contrast})`);
        break;
      }
      case "saturation": {
        const saturation = 1 + (params.value ?? 0);
        filters.push(`saturate(${saturation})`);
        break;
      }
      case "blur": {
        const blur = params.radius ?? params.value ?? 0;
        if (blur > 0) filters.push(`blur(${blur}px)`);
        break;
      }
      case "hue": {
        const hue = params.value ?? 0;
        filters.push(`hue-rotate(${hue * 360}deg)`);
        break;
      }
      case "grayscale": {
        const grayscale = params.value ?? 1;
        filters.push(`grayscale(${grayscale})`);
        break;
      }
      case "sepia": {
        const sepia = params.value ?? 1;
        filters.push(`sepia(${sepia})`);
        break;
      }
      case "invert": {
        const invert = params.value ?? 1;
        filters.push(`invert(${invert})`);
        break;
      }
      default:
        break;
    }
  }
  if (colorGrading) {
    if (colorGrading.brightness !== undefined && colorGrading.brightness !== 0) {
      filters.push(`brightness(${1 + colorGrading.brightness})`);
    }
    if (colorGrading.contrast !== undefined && colorGrading.contrast !== 1) {
      filters.push(`contrast(${colorGrading.contrast})`);
    }
    if (colorGrading.saturation !== undefined && colorGrading.saturation !== 1) {
      filters.push(`saturate(${colorGrading.saturation})`);
    }
  }
  return filters.join(" ");
}
