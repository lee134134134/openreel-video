import { describe, expect, it } from "vitest";
import { EFFECT_SHADERS, PAPER_SHADER_DEFS } from "./shaders";
import { buildMergedShaderChain, canMergeShaderChain } from "./motion-shader-batch";

describe("motion shader batch merging (L4)", () => {
  const [first, second] = EFFECT_SHADERS;

  it("merges compatible effect shaders into one fragment program with prefix-renamed uniforms", () => {
    expect(canMergeShaderChain([first, second])).toBe(true);
    const merged = buildMergedShaderChain([first, second]);
    expect(merged).not.toBeNull();
    const glsl = merged!.glsl;
    expect(merged!.prefixes).toEqual(["c0_", "c1_"]);
    expect(glsl.match(/#version 300 es/g)?.length).toBe(1);
    expect(glsl.match(/void main\(\)/g)?.length).toBe(1);
    expect(glsl).toContain("vec4 c0_pass(vec2 vUv)");
    expect(glsl).toContain("vec4 c1_pass(vec2 vUv)");
    expect(glsl).toContain("fragColor = c1_pass(vUv);");
    // Pass 1 samples pass 0 instead of a second input texture.
    expect(glsl).toMatch(/c0_pass\(/);
  });

  it("prefixes non-shared uniforms per pass so chains with same param names do not collide", () => {
    const dither = EFFECT_SHADERS.find((def) => def.id === "dither")!;
    const posterize = EFFECT_SHADERS.find((def) => def.id === "posterize")!;
    const merged = buildMergedShaderChain([dither, posterize]);
    expect(merged).not.toBeNull();
    expect(merged!.glsl).toContain("uniform float c0_u_levels;");
    expect(merged!.glsl).toContain("uniform float c1_u_levels;");
    expect(merged!.glsl).toContain("uniform vec2 u_resolution;");
    expect(merged!.glsl).not.toMatch(/uniform\s+sampler2D\s+c0_u_input/);
  });

  it("rejects paper/noise shaders and single-custom shaders from merging", () => {
    const paper = PAPER_SHADER_DEFS[0];
    expect(paper.vertexShader).toBeTruthy();
    expect(canMergeShaderChain([paper])).toBe(false);
    expect(buildMergedShaderChain([paper])).toBeNull();
    expect(
      canMergeShaderChain([{ ...first, vertexShader: "#version 300 es\nvoid main(){}" }]),
    ).toBe(false);
    expect(canMergeShaderChain([])).toBe(false);
  });
});
