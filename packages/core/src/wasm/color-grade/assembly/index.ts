/**
 * 3D LUT trilinear interpolation over RGBA pixels.
 * Mirrors the JS implementation in color-grading-engine.ts exactly (f64 math,
 * clamp + round on write) so the WASM and JS paths are bit-identical.
 */
export function applyLut3D(
  data: Uint8Array,
  lut: Uint8Array,
  lutSize: i32,
  intensity: f64,
): void {
  const maxIdx: f64 = <f64>(lutSize - 1);
  const sizeSq: i32 = lutSize * lutSize;

  for (let i = 0; i < data.length; i += 4) {
    const r: f64 = <f64>data[i] / 255.0;
    const g: f64 = <f64>data[i + 1] / 255.0;
    const b: f64 = <f64>data[i + 2] / 255.0;

    const rIdx: f64 = r * maxIdx;
    const gIdx: f64 = g * maxIdx;
    const bIdx: f64 = b * maxIdx;

    const r0: i32 = <i32>rIdx;
    const g0: i32 = <i32>gIdx;
    const b0: i32 = <i32>bIdx;

    const r1: i32 = r0 + 1 < lutSize ? r0 + 1 : lutSize - 1;
    const g1: i32 = g0 + 1 < lutSize ? g0 + 1 : lutSize - 1;
    const b1: i32 = b0 + 1 < lutSize ? b0 + 1 : lutSize - 1;

    const rFrac: f64 = rIdx - <f64>r0;
    const gFrac: f64 = gIdx - <f64>g0;
    const bFrac: f64 = bIdx - <f64>b0;

    for (let channel = 0; channel < 3; channel++) {
      const i000: i32 = (b0 * sizeSq + g0 * lutSize + r0) * 3 + channel;
      const i100: i32 = (b0 * sizeSq + g0 * lutSize + r1) * 3 + channel;
      const i010: i32 = (b0 * sizeSq + g1 * lutSize + r0) * 3 + channel;
      const i110: i32 = (b0 * sizeSq + g1 * lutSize + r1) * 3 + channel;
      const i001: i32 = (b1 * sizeSq + g0 * lutSize + r0) * 3 + channel;
      const i101: i32 = (b1 * sizeSq + g0 * lutSize + r1) * 3 + channel;
      const i011: i32 = (b1 * sizeSq + g1 * lutSize + r0) * 3 + channel;
      const i111: i32 = (b1 * sizeSq + g1 * lutSize + r1) * 3 + channel;

      const c000: f64 = <f64>lut[i000] / 255.0;
      const c100: f64 = <f64>lut[i100] / 255.0;
      const c010: f64 = <f64>lut[i010] / 255.0;
      const c110: f64 = <f64>lut[i110] / 255.0;
      const c001: f64 = <f64>lut[i001] / 255.0;
      const c101: f64 = <f64>lut[i101] / 255.0;
      const c011: f64 = <f64>lut[i011] / 255.0;
      const c111: f64 = <f64>lut[i111] / 255.0;

      const c00: f64 = c000 * (1.0 - rFrac) + c100 * rFrac;
      const c01: f64 = c001 * (1.0 - rFrac) + c101 * rFrac;
      const c10: f64 = c010 * (1.0 - rFrac) + c110 * rFrac;
      const c11: f64 = c011 * (1.0 - rFrac) + c111 * rFrac;

      const c0: f64 = c00 * (1.0 - gFrac) + c10 * gFrac;
      const c1: f64 = c01 * (1.0 - gFrac) + c11 * gFrac;

      const value: f64 = c0 * (1.0 - bFrac) + c1 * bFrac;
      const base: f64 = channel == 0 ? r : channel == 1 ? g : b;
      let out: f64 = Math.round((base * (1.0 - intensity) + value * intensity) * 255.0);
      if (out < 0.0) out = 0.0;
      else if (out > 255.0) out = 255.0;

      data[i + channel] = <u8>out;
    }
  }
}

export function allocateU8(length: i32): Uint8Array {
  return new Uint8Array(length);
}

/** Data pointer of an allocated Uint8Array (for JS marshalling). */
export function dataStartU8(array: Uint8Array): usize {
  return array.dataStart;
}
