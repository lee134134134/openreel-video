import type { EncoderBackend } from "./encoder-backend";
import type { Project } from "../types/project";
import type { VideoExportSettings } from "./types";

interface WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface MediabunnyWorkerBackendOptions {
  createWorker?: () => WorkerLike;
}

interface ChunkWrite {
  position: number;
  data: Uint8Array;
}

/**
 * Export encoder backend that runs mediabunny inside `export-worker.ts` (W1).
 *
 * It supplements/replaces the main-thread `WebCodecsBackend` whenever the
 * Worker API is available; ExportEngine keeps the main-thread backend as the
 * fallback in environments without workers (Node tests, older browsers).
 * Frames are transferred to the worker and acknowledged one at a time so a
 * long export never queues an unbounded number of ImageBitmaps in memory.
 */
export class MediabunnyWorkerBackend implements EncoderBackend {
  readonly requiresWebCodecsClamping = true;
  readonly needsFrameThrottling = false;
  readonly normalizesProResToH264 = true;
  readonly audioBeforeVideo = true;

  private readonly createWorker: () => WorkerLike;
  private worker: WorkerLike | null = null;
  private writableStream: FileSystemWritableFileStream | null = null;
  private bytesWritten = 0;
  private totalFrames = 1;
  private frameIndex = 0;
  private failure: Error | null = null;
  private readyWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private completeWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private frameWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private audioWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private chunkQueue: ChunkWrite[] = [];
  private draining: Promise<void> | null = null;

  constructor(options: MediabunnyWorkerBackendOptions = {}) {
    this.createWorker =
      options.createWorker ??
      (() => new Worker(new URL("./export-worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike);
  }

  getBytesWritten(): number {
    return this.bytesWritten;
  }

  async start(
    settings: VideoExportSettings,
    project: Project,
    writableStream?: FileSystemWritableFileStream,
  ): Promise<void> {
    if (!writableStream) {
      throw new Error("No writable stream provided. Export requires a file destination.");
    }
    this.writableStream = writableStream;
    this.failure = null;
    this.bytesWritten = 0;
    this.frameIndex = 0;
    this.chunkQueue = [];
    this.draining = null;
    const tracks = project.timeline?.tracks ?? [];
    const timelineEnd = tracks.reduce(
      (max, track) => track.clips.reduce((inner, clip) => Math.max(inner, clip.startTime + clip.duration), max),
      0,
    );
    this.totalFrames = Math.max(1, Math.ceil(timelineEnd * settings.frameRate - 1e-7));

    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = (event: MessageEvent) => this.handleMessage(event.data as Record<string, unknown>);
    worker.onerror = (event: ErrorEvent) => {
      this.fail(new Error(event.message || "Export worker failed"));
    };

    const ready = new Promise<void>((resolve, reject) => {
      this.readyWaiter = { resolve, reject };
    });
    worker.postMessage({
      type: "init",
      settings,
      projectName: project.name,
      useStreamTarget: true,
    });
    await ready;
  }

  async addVideoFrame(frame: ImageBitmap, timestampSec: number, _durationSec: number): Promise<void> {
    this.throwIfFailed();
    const worker = this.requireWorker();
    const ack = new Promise<void>((resolve, reject) => {
      this.frameWaiters.push({ resolve, reject });
    });
    const index = this.frameIndex++;
    try {
      worker.postMessage(
        {
          type: "addFrame",
          frame,
          frameIndex: index,
          timestamp: timestampSec,
          totalFrames: this.totalFrames,
        },
        [frame as unknown as Transferable],
      );
    } catch (error) {
      this.frameWaiters.pop();
      try {
        frame.close();
      } catch {
        // ignore
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    await ack;
    this.throwIfFailed();
  }

  async addAudioBuffer(buffer: AudioBuffer): Promise<void> {
    this.throwIfFailed();
    const worker = this.requireWorker();
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      channels.push(new Float32Array(buffer.getChannelData(channel)));
    }
    const ack = new Promise<void>((resolve, reject) => {
      this.audioWaiters.push({ resolve, reject });
    });
    worker.postMessage(
      {
        type: "addAudio",
        audioBuffer: { channels, sampleRate: buffer.sampleRate, length: buffer.length },
      },
      channels.map((channel) => channel.buffer),
    );
    await ack;
    this.throwIfFailed();
  }

  closeAudio(): void {
    // Audio samples are consumed in order by the worker; acknowledgement
    // happens in addAudioBuffer(), so nothing else is needed here.
  }

  async finalize(): Promise<void> {
    this.throwIfFailed();
    const worker = this.requireWorker();
    const complete = new Promise<void>((resolve, reject) => {
      this.completeWaiter = { resolve, reject };
    });
    worker.postMessage({ type: "finalize" });
    await complete;
    await this.drainChunks();
    if (this.failure) throw this.failure;
    try {
      // Closing the destination flushes OPFS / triggers the download anchor,
      // matching the main-thread WebCodecsBackend finalize contract.
      await this.writableStream?.close();
    } finally {
      worker.terminate();
      this.worker = null;
    }
  }

  async abort(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.postMessage({ type: "cancel" });
      } catch {
        // Worker may already be gone.
      }
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    }
    const error = new Error("Export cancelled");
    this.failure = error;
    this.readyWaiter?.reject(error);
    this.completeWaiter?.reject(error);
    for (const waiter of this.frameWaiters.splice(0)) waiter.reject(error);
    for (const waiter of this.audioWaiters.splice(0)) waiter.reject(error);
    this.chunkQueue = [];
  }

  private requireWorker(): WorkerLike {
    if (!this.worker) throw new Error("Export worker is not initialized");
    return this.worker;
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.readyWaiter?.reject(error);
    this.completeWaiter?.reject(error);
    for (const waiter of this.frameWaiters.splice(0)) waiter.reject(error);
    for (const waiter of this.audioWaiters.splice(0)) waiter.reject(error);
    this.worker?.terminate();
    this.worker = null;
  }

  private handleMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case "ready":
        this.readyWaiter?.resolve();
        this.readyWaiter = null;
        break;
      case "frameProcessed": {
        const waiter = this.frameWaiters.shift();
        waiter?.resolve();
        break;
      }
      case "audioProcessed": {
        const waiter = this.audioWaiters.shift();
        waiter?.resolve();
        break;
      }
      case "chunk": {
        const chunk = message.chunk as { data: Uint8Array; position: number } | undefined;
        if (!chunk) break;
        this.chunkQueue.push({ position: chunk.position, data: new Uint8Array(chunk.data) });
        this.drainChunks().catch((error) => this.fail(error instanceof Error ? error : new Error(String(error))));
        break;
      }
      case "complete": {
        this.drainChunks()
          .then(() => {
            this.completeWaiter?.resolve();
            this.completeWaiter = null;
          })
          .catch((error) => this.fail(error instanceof Error ? error : new Error(String(error))));
        break;
      }
      case "error": {
        this.fail(new Error(String(message.error ?? "Export worker failed")));
        break;
      }
      default:
        break;
    }
  }

  private drainChunks(): Promise<void> {
    if (!this.draining) {
      this.draining = (async () => {
        try {
          const stream = this.writableStream;
          if (!stream) throw new Error("No writable stream provided");
          while (this.chunkQueue.length > 0) {
            const chunk = this.chunkQueue.shift()!;
            await stream.seek(chunk.position);
            await stream.write(chunk.data as unknown as FileSystemWriteChunkType);
            this.bytesWritten += chunk.data.byteLength;
          }
        } finally {
          this.draining = null;
        }
      })();
    }
    return this.draining;
  }
}
