import { WorkerRpcClient } from "../workers/rpc";
import {
  runMotionOpticalFlowTask,
  type MotionOpticalFlowRequest,
  type MotionOpticalFlowResponse,
} from "./motion-optical-flow-tasks";
import type {
  OpticalFlowFrame,
  OpticalFlowOptions,
  OpticalFlowPoint,
  OpticalFlowSample,
} from "./motion-optical-flow";

/**
 * Motion-tracking kernel that runs in a Web Worker when possible and falls
 * back to the current thread elsewhere. Used by long frame-by-frame tracking
 * passes so seeking and painting stay responsive.
 */
export class MotionOpticalFlowWorkerClient {
  private readonly rpc: WorkerRpcClient<
    MotionOpticalFlowRequest,
    MotionOpticalFlowResponse
  >;

  constructor() {
    this.rpc = new WorkerRpcClient<
      MotionOpticalFlowRequest,
      MotionOpticalFlowResponse
    >({
      createWorker: () =>
        new Worker(new URL("./motion-optical-flow-worker.ts", import.meta.url), {
          type: "module",
        }),
      execute: runMotionOpticalFlowTask,
      timeoutMs: 30_000,
    });
  }

  get usingWorker(): boolean {
    return this.rpc.usingWorker;
  }

  async trackStep(
    previous: OpticalFlowFrame,
    next: OpticalFlowFrame,
    position: OpticalFlowPoint,
    options?: OpticalFlowOptions,
  ): Promise<OpticalFlowSample> {
    const response = await this.rpc.request({
      kind: "step",
      previous,
      next,
      position,
      options,
    });
    if (response.kind !== "step") {
      throw new Error("Unexpected motion optical flow worker response");
    }
    return response.sample;
  }

  async trackPath(
    frames: readonly OpticalFlowFrame[],
    startPosition: OpticalFlowPoint,
    options?: OpticalFlowOptions,
  ): Promise<OpticalFlowSample[]> {
    const response = await this.rpc.request({
      kind: "path",
      frames,
      startPosition,
      options,
    });
    if (response.kind !== "path") {
      throw new Error("Unexpected motion optical flow worker response");
    }
    return response.samples;
  }

  dispose(): void {
    this.rpc.dispose();
  }
}
