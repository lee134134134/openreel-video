import { describe, expect, it } from "vitest";
import { FrameCache, resolveFrameCacheBytes } from "./frame-cache";

function fakeBitmap(width = 100, height = 100, onClose?: () => void): ImageBitmap {
  return { width, height, close: onClose ?? (() => {}) } as unknown as ImageBitmap;
}

describe("resolveFrameCacheBytes", () => {
  it("scales with memory and clamps to 256MB..1GB", () => {
    expect(resolveFrameCacheBytes(1)).toBe(256 * 1024 * 1024);
    expect(resolveFrameCacheBytes(8)).toBe(Math.round(816 * 1024 * 1024));
    expect(resolveFrameCacheBytes(24)).toBe(1024 * 1024 * 1024);
    expect(resolveFrameCacheBytes()).toBe(Math.round(816 * 1024 * 1024));
    expect(resolveFrameCacheBytes(Number.NaN)).toBe(Math.round(816 * 1024 * 1024));
  });
});

describe("FrameCache", () => {
  it("evicts frames over the size budget", () => {
    let closed = 0;
    const cache = new FrameCache({ maxFrames: 10, maxSizeBytes: 100 * 100 * 4 * 2 });
    for (let i = 0; i < 4; i += 1) {
      cache.set(`media:${i}`, fakeBitmap(100, 100, () => { closed += 1; }), "media");
    }
    const stats = cache.getStats();
    expect(stats.entries).toBeLessThanOrEqual(2);
    expect(stats.sizeBytes).toBeLessThanOrEqual(100 * 100 * 4 * 2);
    cache.clear();
    expect(closed).toBeGreaterThan(0);
  });

  it("reports hits and misses", () => {
    const cache = new FrameCache();
    cache.set("m:0", fakeBitmap(), "m");
    expect(cache.get("m:0")).not.toBeNull();
    expect(cache.get("m:missing")).toBeNull();
    const stats = cache.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
    expect(stats.hitRate).toBeCloseTo(0.5);
    cache.clear();
  });
});
