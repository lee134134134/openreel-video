import { describe, expect, it } from "vitest";
import { createAudioBufferCacheKeyResolver } from "./audio-buffer-cache";

describe("audio buffer cache source identity", () => {
  it("reuses a key for the same media, track, and immutable Blob", () => {
    const getKey = createAudioBufferCacheKeyResolver();
    const source = new Blob(["take one"], { type: "audio/mpeg" });

    expect(getKey("media-1", undefined, source)).toBe(getKey("media-1", 0, source));
  });

  it("does not reuse a decoded-buffer key after a same-ID Blob replacement", () => {
    const getKey = createAudioBufferCacheKeyResolver();
    const oldSource = new Blob(["old take"], { type: "audio/mpeg" });
    const replacement = new Blob(["new take"], { type: "audio/mpeg" });

    expect(getKey("media-1", 0, oldSource)).not.toBe(getKey("media-1", 0, replacement));
  });

  it("keeps tracks and media IDs isolated for a shared source Blob", () => {
    const getKey = createAudioBufferCacheKeyResolver();
    const source = new Blob(["audio"], { type: "audio/mpeg" });

    expect(getKey("media-1", 0, source)).not.toBe(getKey("media-1", 1, source));
    expect(getKey("media-1", 0, source)).not.toBe(getKey("media-2", 0, source));
  });
});
