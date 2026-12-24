import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackEngine, type PlaybackEngineConfig } from "./playback-engine";
import { FrameRingBuffer } from "./frame-ring-buffer";
import {
  getDefaultTaskPriorityScheduler,
  resetDefaultTaskPriorityScheduler,
} from "../workers/task-priority";

afterEach(() => {
  resetDefaultTaskPriorityScheduler();
});

function fakeBitmap() {
  const bitmap = {
    width: 10,
    height: 10,
    close: vi.fn(),
  };
  return bitmap;
}

type PrivatePlayback = {
  config: PlaybackEngineConfig | null;
  frameBuffer: Array<{ frame: ImageBitmap; timestamp: number }>;
  displayedFrame: ImageBitmap | null;
  displayFrame: (time: number) => void;
  emitFrame: (frame: ImageBitmap, timestamp: number) => void;
  clearBuffer: () => void;
};

describe("PlaybackEngine frame lifecycle (M2)", () => {
  it("closes the previous displayed frame when the next frame is emitted", () => {
    const onFrame = vi.fn();
    const engine = new PlaybackEngine();
    const priv = engine as unknown as PrivatePlayback;
    priv.config = {
      frameRate: 30,
      width: 10,
      height: 10,
      bufferAhead: 10,
      onFrame,
    };
    const b1 = fakeBitmap();
    const b2 = fakeBitmap();
    priv.frameBuffer = [
      { frame: b1 as unknown as ImageBitmap, timestamp: 0 },
      { frame: b2 as unknown as ImageBitmap, timestamp: 0.033 },
    ];

    priv.displayFrame(0.01);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenLastCalledWith(b1, 0);
    expect(priv.displayedFrame).toBe(b1);
    expect(b1.close).not.toHaveBeenCalled();

    priv.displayFrame(0.04);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenLastCalledWith(b2, 0.033);
    expect(priv.displayedFrame).toBe(b2);
    expect(b1.close).toHaveBeenCalledTimes(1);
    expect(b2.close).not.toHaveBeenCalled();
  });

  it("closes pending and displayed frames on clearBuffer", () => {
    const onFrame = vi.fn();
    const engine = new PlaybackEngine();
    const priv = engine as unknown as PrivatePlayback;
    priv.config = {
      frameRate: 30,
      width: 10,
      height: 10,
      bufferAhead: 10,
      onFrame,
    };
    const shown = fakeBitmap();
    const pending = fakeBitmap();
    priv.frameBuffer = [
      { frame: shown as unknown as ImageBitmap, timestamp: 0 },
      { frame: pending as unknown as ImageBitmap, timestamp: 0.033 },
    ];

    priv.displayFrame(0.01);
    priv.clearBuffer();

    expect(priv.frameBuffer).toEqual([]);
    expect(priv.displayedFrame).toBeNull();
    expect(shown.close).toHaveBeenCalledTimes(1);
    expect(pending.close).toHaveBeenCalledTimes(1);
  });

  it("keeps ownership of emitted frames safe across repeated overwrites", () => {
    const onFrame = vi.fn();
    const engine = new PlaybackEngine();
    const priv = engine as unknown as PrivatePlayback;
    priv.config = {
      frameRate: 30,
      width: 10,
      height: 10,
      bufferAhead: 10,
      onFrame,
    };
    const frames = Array.from({ length: 10 }, () => fakeBitmap());
    for (const [index, frame] of frames.entries()) {
      priv.emitFrame(frame as unknown as ImageBitmap, index / 30);
    }
    for (const frame of frames.slice(0, 9)) {
      expect(frame.close).toHaveBeenCalledTimes(1);
    }
    expect(frames[9].close).not.toHaveBeenCalled();
    priv.clearBuffer();
    expect(frames[9].close).toHaveBeenCalledTimes(1);
  });
});

describe("PlaybackEngine foreground priority lease (M4)", () => {
  it("holds a preview lease only while playing and releases on stop/dispose", () => {
    const engine = new PlaybackEngine();
    const priv = engine as unknown as {
      setState: (state: "idle" | "buffering" | "playing" | "paused" | "seeking") => void;
    };
    const scheduler = getDefaultTaskPriorityScheduler();
    expect(scheduler.isForegroundActive()).toBe(false);

    priv.setState("playing");
    expect(scheduler.stats()).toMatchObject({ foregroundActive: true, foregroundLeases: 1 });
    priv.setState("paused");
    expect(scheduler.isForegroundActive()).toBe(false);
    priv.setState("playing");
    priv.setState("buffering");
    expect(scheduler.isForegroundActive()).toBe(false);

    priv.setState("playing");
    engine.dispose();
    expect(scheduler.isForegroundActive()).toBe(false);
    expect(scheduler.stats().foregroundLeases).toBe(0);
  });
});

describe("Playback lifecycle regression (V2)", () => {
  it("leaves no foreground leases or open frames after 10 play/stop cycles", () => {
    const engine = new PlaybackEngine();
    const priv = engine as unknown as {
      config: PlaybackEngineConfig | null;
      setState: (state: "idle" | "buffering" | "playing" | "paused" | "seeking") => void;
      emitFrame: (frame: ImageBitmap, timestamp: number) => void;
      clearBuffer: () => void;
    };
    priv.config = {
      frameRate: 30,
      width: 10,
      height: 10,
      bufferAhead: 10,
      onFrame: vi.fn(),
    };
    const scheduler = getDefaultTaskPriorityScheduler();

    for (let cycle = 0; cycle < 10; cycle += 1) {
      priv.setState("playing");
      expect(scheduler.isForegroundActive()).toBe(true);
      const frames = Array.from({ length: 6 }, () => fakeBitmap());
      for (const [index, frame] of frames.entries()) {
        priv.emitFrame(frame as unknown as ImageBitmap, index / 30);
      }
      priv.setState("idle");
      priv.clearBuffer();
      expect(scheduler.isForegroundActive()).toBe(false);
      for (const frame of frames) {
        expect(frame.close).toHaveBeenCalledTimes(1);
      }
    }
    expect(scheduler.stats().foregroundLeases).toBe(0);
  });
});

describe("FrameRingBuffer bitmap lifecycle (M2)", () => {
  it("closes evicted, overwritten and reset bitmaps", () => {
    const buffer = new FrameRingBuffer(2);
    const frames = Array.from({ length: 5 }, () => fakeBitmap());
    for (const [index, frame] of frames.entries()) {
      buffer.write(frame as unknown as ImageBitmap, index / 30, index);
    }
    // Buffer keeps the 2 newest frames; earlier writes were closed on overwrite.
    expect(frames[0].close).toHaveBeenCalledTimes(1);
    expect(frames[1].close).toHaveBeenCalledTimes(1);
    expect(frames[2].close).toHaveBeenCalledTimes(1);
    expect(frames[3].close).not.toHaveBeenCalled();
    expect(frames[4].close).not.toHaveBeenCalled();
    buffer.dispose();
    expect(frames[3].close).toHaveBeenCalledTimes(1);
    expect(frames[4].close).toHaveBeenCalledTimes(1);
  });
});
