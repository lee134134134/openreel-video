import { afterEach, describe, expect, it, vi } from "vitest";
import type { Effect } from "../types/timeline";
import {
  normalizedToCssFilter,
  normalizeEffectParams,
  probeEffectsBackendCapabilities,
  selectEffectsBackend,
} from "./effects-backend";

describe("effects backend tiering (G3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("selects WebGPU → WebGL2 → CPU in capability order", () => {
    expect(selectEffectsBackend({ webgpu: true, webgl2: true })).toBe("webgpu");
    expect(selectEffectsBackend({ webgpu: false, webgl2: true })).toBe("webgl2");
    expect(selectEffectsBackend({ webgpu: false, webgl2: false })).toBe("cpu");
    expect(selectEffectsBackend({})).toBe("cpu");
  });

  it("probes runtime capabilities without throwing in Node", () => {
    const caps = probeEffectsBackendCapabilities();
    expect(caps).toEqual({ webgpu: false, webgl2: false, cpu: true });
  });

  it("normalizes effect + grading params into one shared representation", () => {
    const effects: Effect[] = [
      { id: "b", type: "brightness", enabled: true, params: { value: 0.2 } },
      { id: "c", type: "contrast", enabled: true, params: { value: 0.1 } },
      { id: "s", type: "saturation", enabled: true, params: { value: 0.3 } },
      { id: "blur", type: "blur", enabled: true, params: { radius: 2 } },
      { id: "hue", type: "hue", enabled: true, params: { value: 0.25 } },
      { id: "off", type: "invert", enabled: false, params: { value: 1 } },
    ];
    const normalized = normalizeEffectParams(effects, {
      brightness: 0.1,
      contrast: -0.05,
      temperature: 0.4,
    });
    expect(normalized).toMatchObject({
      brightness: expect.closeTo(0.3, 5),
      contrast: expect.closeTo(0.05, 5),
      saturation: expect.closeTo(0.3, 5),
      blurPx: 2,
      hueDegrees: 90,
      invert: 0,
      temperature: 0.4,
    });
    const css = normalizedToCssFilter(normalized);
    expect(css).toContain("brightness(1.3)");
    expect(css).toContain("contrast(1.05)");
    expect(css).toContain("saturate(1.3)");
    expect(css).toContain("blur(2px)");
    expect(css).toContain("hue-rotate(90deg)");
    expect(css).not.toContain("invert");
  });

  it("probes WebGL2 when an OffscreenCanvas context exists", () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext(type: string) {
          return type === "webgl2" ? {} : null;
        }
      },
    );
    expect(probeEffectsBackendCapabilities()).toEqual({ webgpu: false, webgl2: true, cpu: true });
  });
});
