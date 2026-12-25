/**
 * Worker-friendly frame operations used by mask / chroma-key / stabilization /
 * motion-tracking stages (W4). Everything works on transferred RGBA buffers so
 * the worker path is zero-copy; the same pure functions back the inline
 * fallback when OffscreenCanvas/Worker are unavailable (e.g. Safari).
 */

export type FrameOpKind = "mask" | "chroma" | "stabilize" | "track";

export interface FrameOpParams {
  /** mask: per-pixel alpha mask (0..255), length width*height. */
  maskAlpha?: Uint8Array | number[];
  /** mask: output alpha multiplier (default 1). */
  strength?: number;
  /** chroma: key colour (default green) and distance thresholds 0..1. */
  keyColor?: [number, number, number];
  similarity?: number;
  smoothness?: number;
  /** stabilize: transform applied to the frame. */
  dx?: number;
  dy?: number;
  scale?: number;
  rotation?: number;
}

export interface FrameOpRequest {
  id: string;
  op: FrameOpKind;
  width: number;
  height: number;
  buffer: ArrayBuffer;
  params?: FrameOpParams;
}

export type FrameOpResult =
  | { kind: "buffer"; buffer: ArrayBuffer }
  | { kind: "track"; x: number; y: number; energy: number };

export interface FrameOpResponse {
  id: string;
  ok: boolean;
  result?: FrameOpResult;
  error?: string;
}

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function applyMaskOp(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  params: FrameOpParams = {},
): void {
  const strength = params.strength ?? 1;
  const mask = params.maskAlpha;
  const pixels = width * height;
  if (mask && mask.length === pixels) {
    for (let i = 0; i < pixels; i += 1) {
      const factor = (Number(mask[i]) / 255) * strength;
      data[i * 4 + 3] = clampByte(data[i * 4 + 3] * factor);
    }
    return;
  }
  // No mask supplied: gentle vignette-style mask keeps the stage meaningful.
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.max(1, Math.min(width, height) / 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dist = Math.hypot(x - cx, y - cy) / radius;
      const factor = (1 - smoothstep(0.8, 1.0, dist)) * strength;
      const idx = (y * width + x) * 4 + 3;
      data[idx] = clampByte(data[idx] * factor);
    }
  }
}

export function applyChromaKeyOp(
  data: Uint8ClampedArray,
  params: FrameOpParams = {},
): void {
  const [kr, kg, kb] = params.keyColor ?? [0, 255, 0];
  const similarity = Math.max(0, Math.min(1, params.similarity ?? 0.12));
  const smoothness = Math.max(0, Math.min(1, params.smoothness ?? 0.1));
  const maxDistance = Math.sqrt(3) * 255;
  for (let i = 0; i < data.length; i += 4) {
    const dist =
      Math.sqrt(
        (data[i] - kr) ** 2 + (data[i + 1] - kg) ** 2 + (data[i + 2] - kb) ** 2,
      ) / maxDistance;
    const alpha = smoothstep(similarity, similarity + smoothness, dist);
    data[i + 3] = clampByte(data[i + 3] * alpha);
  }
}

export function applyStabilizeOp(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  params: FrameOpParams = {},
): Uint8ClampedArray {
  const dx = params.dx ?? 0;
  const dy = params.dy ?? 0;
  const scale = params.scale ?? 1;
  const rotation = params.rotation ?? 0;
  const cos = Math.cos(-rotation);
  const sin = Math.sin(-rotation);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const out = new Uint8ClampedArray(source.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const px = (x - cx) / (scale || 1);
      const py = (y - cy) / (scale || 1);
      const sx = px * cos - py * sin + cx + dx;
      const sy = px * sin + py * cos + cy + dy;
      const ix = Math.round(sx);
      const iy = Math.round(sy);
      if (ix < 0 || iy < 0 || ix >= width || iy >= height) continue;
      const src = (iy * width + ix) * 4;
      const dst = (y * width + x) * 4;
      out[dst] = source[src];
      out[dst + 1] = source[src + 1];
      out[dst + 2] = source[src + 2];
      out[dst + 3] = source[src + 3];
    }
  }
  return out;
}

export function trackCentroidOp(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): { x: number; y: number; energy: number } {
  let weight = 0;
  let sumX = 0;
  let sumY = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const luma =
        (0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2]) /
        255;
      const alpha = data[idx + 3] / 255;
      const w = luma * alpha;
      weight += w;
      sumX += x * w;
      sumY += y * w;
    }
  }
  if (weight <= 1e-6) return { x: width / 2, y: height / 2, energy: 0 };
  return { x: sumX / weight, y: sumY / weight, energy: weight / (width * height) };
}

export function executeFrameOp(request: FrameOpRequest): FrameOpResponse {
  try {
    const data = new Uint8ClampedArray(request.buffer);
    const { width, height, params } = request;
    if (request.op === "track") {
      const result = trackCentroidOp(data, width, height);
      return { id: request.id, ok: true, result: { kind: "track", ...result } };
    }
    if (request.op === "mask") {
      applyMaskOp(data, width, height, params);
      return { id: request.id, ok: true, result: { kind: "buffer", buffer: data.buffer as ArrayBuffer } };
    }
    if (request.op === "chroma") {
      applyChromaKeyOp(data, params);
      return { id: request.id, ok: true, result: { kind: "buffer", buffer: data.buffer as ArrayBuffer } };
    }
    if (request.op === "stabilize") {
      const out = applyStabilizeOp(data, width, height, params);
      return { id: request.id, ok: true, result: { kind: "buffer", buffer: out.buffer as ArrayBuffer } };
    }
    return { id: request.id, ok: false, error: `unknown frame op: ${String(request.op)}` };
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
