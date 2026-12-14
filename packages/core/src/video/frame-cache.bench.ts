import { bench, describe } from "vitest";
import { FrameCache } from "./frame-cache";

const WIDTH = 1280;
const HEIGHT = 720;

function fakeBitmap(): ImageBitmap {
  return { width: WIDTH, height: HEIGHT, close() {} } as unknown as ImageBitmap;
}

describe("FrameCache", () => {
  bench("set 100 frames (50MB budget, evictions)", () => {
    const cache = new FrameCache({ maxFrames: 50, maxSizeBytes: 50 * 1024 * 1024 });
    for (let i = 0; i < 100; i += 1) {
      cache.set(`media:${(i / 30).toFixed(4)}`, fakeBitmap(), "media");
    }
    cache.clear();
  });

  bench("get hit x1000", () => {
    const cache = new FrameCache({ maxFrames: 100, maxSizeBytes: 500 * 1024 * 1024 });
    for (let i = 0; i < 100; i += 1) {
      cache.set(`media:${(i / 30).toFixed(4)}`, fakeBitmap(), "media");
    }
    for (let i = 0; i < 1000; i += 1) {
      cache.get(`media:${(i % 100 / 30).toFixed(4)}`);
    }
    cache.clear();
  });
});
