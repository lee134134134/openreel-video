import type { MotionShaderDef } from "./shaders/types";

export interface MergedShaderChain {
  glsl: string;
  /** Parameter uniform prefix per pass: `c0_`, `c1_`, ... */
  prefixes: readonly string[];
}

const SHARED_UNIFORMS = new Set(["u_input", "u_resolution", "u_time", "u_progress"]);

function extractMain(glsl: string): { header: string; body: string } | null {
  const mainIndex = glsl.indexOf("void main()");
  if (mainIndex < 0) return null;
  const open = glsl.indexOf("{", mainIndex);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < glsl.length; i += 1) {
    const ch = glsl[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { header: glsl.slice(0, mainIndex), body: glsl.slice(open + 1, i) };
      }
    }
  }
  return null;
}

function collectIdentifiers(header: string): string[] {
  const names = new Set<string>();
  for (const match of header.matchAll(/\buniform\s+\w+\s+([A-Za-z_]\w*)/g)) {
    names.add(match[1]);
  }
  for (const match of header.matchAll(/\bconst\s+\w+\s+([A-Za-z_]\w*)/g)) {
    names.add(match[1]);
  }
  for (const match of header.matchAll(/\b(?:void|float|vec[234]|int|bool|mat[234])\s+([A-Za-z_]\w*)\s*\(/g)) {
    names.add(match[1]);
  }
  return [...names].filter((name) => !SHARED_UNIFORMS.has(name) && name !== "main").sort((a, b) => b.length - a.length);
}

function renameIdentifiers(source: string, names: readonly string[], prefix: string): string {
  let result = source;
  for (const name of names) {
    const pattern = new RegExp(`\\b${name}\\b`, "g");
    result = result.replace(pattern, `${prefix}${name}`);
  }
  return result;
}

/**
 * Decide whether a chain of motion shaders can be collapsed into a single
 * fragment shader (one draw call per frame regardless of effect count, L4).
 * Requires the standard effect-shader contract: `u_input` sampler input,
 * `vUv` varying, `fragColor` output and no custom vertex/noise inputs.
 */
export function canMergeShaderChain(defs: readonly MotionShaderDef[]): boolean {
  if (defs.length === 0) return false;
  return defs.every((def) => {
    if (def.needsNoiseTexture || def.inputUniform || def.vertexShader) return false;
    if (!def.glsl.includes("#version 300 es")) return false;
    if (!/uniform\s+sampler2D\s+u_input\s*;/.test(def.glsl)) return false;
    if (!/out\s+vec4\s+fragColor\s*;/.test(def.glsl)) return false;
    if (!/in\s+vec2\s+vUv\s*;/.test(def.glsl)) return false;
    return extractMain(def.glsl) !== null;
  });
}

export function buildMergedShaderChain(
  defs: readonly MotionShaderDef[],
): MergedShaderChain | null {
  if (!canMergeShaderChain(defs)) return null;
  const prefixes: string[] = [];
  const blocks: string[] = [];
  let previousPass = "";
  let includesProgress = false;

  for (let index = 0; index < defs.length; index += 1) {
    const def = defs[index];
    const parsed = extractMain(def.glsl);
    if (!parsed) return null;
    const prefix = `c${index}_`;
    prefixes.push(prefix);
    if (/uniform\s+float\s+u_progress\s*;/.test(parsed.header)) includesProgress = true;

    let header = parsed.header
      .replace(/^\s*#version[^\n]*\n?/m, "")
      .replace(/^\s*precision[^\n]*\n?/gm, "")
      .replace(/^\s*in\s+vec2\s+vUv\s*;\s*$/gm, "")
      .replace(/^\s*out\s+vec4\s+fragColor\s*;\s*$/gm, "")
      .replace(/^\s*uniform\s+sampler2D\s+u_input\s*;\s*$/gm, "")
      .replace(/^\s*uniform\s+vec2\s+u_resolution\s*;\s*$/gm, "")
      .replace(/^\s*uniform\s+float\s+u_time\s*;\s*$/gm, "")
      .replace(/^\s*uniform\s+float\s+u_progress\s*;\s*$/gm, "");

    let body = parsed.body;
    const names = collectIdentifiers(header);
    header = renameIdentifiers(header, names, prefix);
    body = renameIdentifiers(body, names, prefix);
    if (index > 0) {
      body = body.replace(/texture\s*\(\s*u_input\s*,/g, `${previousPass}(`);
    }
    const passName = `${prefix}pass`;
    previousPass = passName;
    blocks.push(
      `${header.trim()}\nvec4 ${passName}(vec2 vUv) {\n  vec4 fragColor = vec4(0.0);${body}\n  return fragColor;\n}`,
    );
  }

  const glsl = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 vUv;",
    "out vec4 fragColor;",
    "uniform sampler2D u_input;",
    "uniform vec2 u_resolution;",
    "uniform float u_time;",
    ...(includesProgress ? ["uniform float u_progress;"] : []),
    ...blocks,
    `void main() { fragColor = ${previousPass}(vUv); }`,
    "",
  ].join("\n\n");
  return { glsl, prefixes };
}
