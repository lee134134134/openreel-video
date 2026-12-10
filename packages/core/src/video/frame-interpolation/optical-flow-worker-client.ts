import { WorkerRpcClient } from "../../workers/rpc";
import {
  runOpticalFlowTask,
  toFramePayload,
  type OpticalFlowRequest,
  type OpticalFlowResponse,
} from "./optical-flow-tasks";
import type { FlowField, InterpolationConfig } from "./types";

/**
 * Optical flow kernel that runs in a Web Worker when possible and falls back
 * to the current thread elsewhere. Mirrors `OpticalFlowCPU`, except that
 * `warpAndBlend` is asynchronous.
 */
export class OpticalFlowWorkerClient {
  private config: InterpolationConfig;
  private readonly rpc: WorkerRpcClient<OpticalFlowRequest, OpticalFlowResponse>;

  constructor(config: InterpolationConfig) {
    this.config = config;
    this.rpc = new WorkerRpcClient<OpticalFlowRequest, OpticalFlowResponse>({
      createWorker: () =>
        new Worker(new URL("./optical-flow-worker.ts", import.meta.url), {
          type: "module",
        }),
      execute: runOpticalFlowTask,
      timeoutMs: 30_000,
    });
  }

  get usingWorker(): boolean {
    return this.rpc.usingWorker;
  }

  /** Switch quality presets without tearing down the worker. */
  setConfig(config: InterpolationConfig): void {
    this.config = config;
  }

  async computeFlowField(
    frame1: ImageData,
    frame2: ImageData,
  ): Promise<FlowField> {
    const response = await this.rpc.request({
      kind: "flow",
      config: this.config,
      frame1: toFramePayload(frame1),
      frame2: toFramePayload(frame2),
    });
    if (response.kind !== "flow") {
      throw new Error("Unexpected optical flow worker response");
    }
    return response.flow;
  }

  async warpAndBlend(
    frame1: ImageData,
    frame2: ImageData,
    flow: FlowField,
    t: number,
  ): Promise<ImageData> {
    const response = await this.rpc.request({
      kind: "warp",
      config: this.config,
      frame1: toFramePayload(frame1),
      frame2: toFramePayload(frame2),
      flow,
      t,
    });
    if (response.kind !== "warp") {
      throw new Error("Unexpected optical flow worker response");
    }
    const { width, height, data } = response.frame;
    return new ImageData(
      data as unknown as Uint8ClampedArray<ArrayBuffer>,
      width,
      height,
    );
  }

  dispose(): void {
    this.rpc.dispose();
  }
}
