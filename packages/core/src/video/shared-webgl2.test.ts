import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireSharedWebGL2Context,
  getSharedWebGL2ContextCount,
  resetSharedWebGL2ContextForTests,
} from "./shared-webgl2";
import { MotionShaderRenderer } from "../motion/motion-shader-renderer";

class FakeCanvas {
  width: number;
  height: number;
  getContext = vi.fn(() => ({ tag: "shared-gl" }));
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
}

describe("Shared WebGL2 context (L1)", () => {
  afterEach(() => {
    resetSharedWebGL2ContextForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates a single context reused by all callers", () => {
    vi.stubGlobal("OffscreenCanvas", FakeCanvas);

    const first = acquireSharedWebGL2Context(100, 50);
    const second = acquireSharedWebGL2Context(200, 100);

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(getSharedWebGL2ContextCount()).toBe(1);
    expect(first?.canvas.width).toBe(200);
    expect(first?.canvas.height).toBe(100);
    expect((first?.canvas as unknown as FakeCanvas).getContext).toHaveBeenCalledTimes(1);
  });

  it("keeps a single context when probed by MotionShaderRenderer.isSupported()", () => {
    vi.stubGlobal("OffscreenCanvas", FakeCanvas);
    const shared = acquireSharedWebGL2Context(64, 32);
    expect(MotionShaderRenderer.isSupported()).toBe(true);
    expect(getSharedWebGL2ContextCount()).toBe(1);
    expect(shared?.canvas.width).toBe(64);
    expect(shared?.canvas.height).toBe(32);
  });
});
