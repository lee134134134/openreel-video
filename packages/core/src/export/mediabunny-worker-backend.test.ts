import { describe, expect, it, vi } from "vitest";
import { MediabunnyWorkerBackend } from "./mediabunny-worker-backend";
import type { Project } from "../types/project";
import type { VideoExportSettings } from "./types";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  received: Array<{ message: Record<string, unknown>; transfer?: Transferable[] }> = [];
  terminated = false;

  postMessage(message: Record<string, unknown>, transfer?: Transferable[]): void {
    this.received.push({ message, transfer });
    const reply = (data: Record<string, unknown>) => this.onmessage?.({ data } as MessageEvent);
    switch (message.type) {
      case "init":
        reply({ type: "ready" });
        break;
      case "addFrame": {
        const frame = message.frame as unknown as { close: () => void };
        frame.close();
        reply({ type: "frameProcessed" });
        break;
      }
      case "addAudio":
        reply({ type: "audioProcessed" });
        break;
      case "finalize":
        reply({ type: "chunk", chunk: { data: new Uint8Array([1, 2, 3, 4]), position: 0 } });
        reply({ type: "chunk", chunk: { data: new Uint8Array([5, 6]), position: 4 } });
        reply({ type: "complete", progress: 1, phase: "complete" });
        break;
      default:
        break;
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

function makeProject(): Project {
  return {
    name: "worker-export-test",
    timeline: {
      tracks: [
        {
          id: "t1",
          clips: [{ id: "c1", startTime: 0, duration: 0.2 }],
        },
      ],
    },
  } as unknown as Project;
}

const settings = {
  format: "mp4",
  codec: "h264",
  width: 640,
  height: 360,
  frameRate: 30,
  bitrate: 4,
  keyframeInterval: 60,
  audioSettings: { sampleRate: 48000, channels: 2, bitrate: 128 },
} as unknown as VideoExportSettings;

describe("MediabunnyWorkerBackend (W1)", () => {
  it("transfers frames/audio to the worker and streams chunks to the destination", async () => {
    const worker = new FakeWorker();
    const backend = new MediabunnyWorkerBackend({ createWorker: () => worker });
    const seek = vi.fn(async () => undefined);
    const write = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const stream = { seek, write, close, abort: vi.fn(async () => undefined) } as unknown as FileSystemWritableFileStream;
    const frame = { close: vi.fn() } as unknown as ImageBitmap;
    const audioBuffer = {
      numberOfChannels: 1,
      length: 4,
      sampleRate: 48000,
      getChannelData: () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
    } as unknown as AudioBuffer;

    await backend.start(settings, makeProject(), stream);
    await backend.addVideoFrame(frame, 0, 1 / 30);
    await backend.addAudioBuffer(audioBuffer);
    await backend.finalize();

    expect(worker.received.map((entry) => entry.message.type)).toEqual([
      "init",
      "addFrame",
      "addAudio",
      "finalize",
    ]);
    expect(worker.received[1].transfer).toEqual([frame]);
    expect(worker.received[2].transfer).toHaveLength(1);
    expect(frame.close).toHaveBeenCalledOnce();
    expect(seek.mock.calls).toEqual([[0], [4]]);
    expect(write).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expect(backend.getBytesWritten()).toBe(6);
    expect(worker.terminated).toBe(true);
  });

  it("rejects pending work and terminates the worker on abort", async () => {
    const worker = new FakeWorker();
    const backend = new MediabunnyWorkerBackend({ createWorker: () => worker });
    const stream = { seek: vi.fn(), write: vi.fn(), abort: vi.fn() } as unknown as FileSystemWritableFileStream;
    await backend.start(settings, makeProject(), stream);
    // Stall frame acknowledgements so addVideoFrame stays pending.
    worker.postMessage = vi.fn();
    const frame = { close: vi.fn() } as unknown as ImageBitmap;
    const pending = backend.addVideoFrame(frame, 0, 1 / 30);
    await backend.abort();
    await expect(pending).rejects.toThrow("Export cancelled");
    expect(worker.terminated).toBe(true);
  });
});
