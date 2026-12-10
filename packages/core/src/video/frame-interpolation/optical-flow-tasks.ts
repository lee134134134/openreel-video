import { OpticalFlowCPU } from "./optical-flow-cpu";
import type { FlowField, InterpolationConfig } from "./types";

/** Plain, structured-clone friendly frame payload used across the worker boundary. */
export interface OpticalFlowFramePayload {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export type OpticalFlowRequest =
  | {
      kind: "flow";
      config: InterpolationConfig;
      frame1: OpticalFlowFramePayload;
      frame2: OpticalFlowFramePayload;
    }
  | {
      kind: "warp";
      config: InterpolationConfig;
      frame1: OpticalFlowFramePayload;
      frame2: OpticalFlowFramePayload;
      flow: FlowField;
      t: number;
    };

export type OpticalFlowResponse =
  | { kind: "flow"; flow: FlowField }
  | { kind: "warp"; frame: OpticalFlowFramePayload };

const engines = new Map<string, OpticalFlowCPU>();

function configKey(config: InterpolationConfig): string {
  return `${config.blockSize}:${config.searchRadius}:${config.pyramidLevels}`;
}

function getEngine(config: InterpolationConfig): OpticalFlowCPU {
  const key = configKey(config);
  let engine = engines.get(key);
  if (!engine) {
    engine = new OpticalFlowCPU(config);
    engines.set(key, engine);
  }
  return engine;
}

export function toFramePayload(image: ImageData): OpticalFlowFramePayload {
  return { width: image.width, height: image.height, data: image.data };
}

export function fromFramePayload(payload: OpticalFlowFramePayload): ImageData {
  return new ImageData(
    payload.data as unknown as Uint8ClampedArray<ArrayBuffer>,
    payload.width,
    payload.height,
  );
}

/**
 * Runs one optical-flow kernel request. Shared by the worker entry and the
 * main-thread fallback so both paths produce identical results.
 */
export async function runOpticalFlowTask(
  request: OpticalFlowRequest,
): Promise<OpticalFlowResponse> {
  const engine = getEngine(request.config);
  const frame1 = fromFramePayload(request.frame1);
  const frame2 = fromFramePayload(request.frame2);

  if (request.kind === "flow") {
    const flow = await engine.computeFlowField(frame1, frame2);
    return { kind: "flow", flow };
  }

  const image = engine.warpAndBlend(frame1, frame2, request.flow, request.t);
  return {
    kind: "warp",
    frame: { width: image.width, height: image.height, data: image.data },
  };
}

/** Buffers owned by the response that can be moved instead of copied. */
export function opticalFlowTransferables(
  response: OpticalFlowResponse,
): Transferable[] {
  return response.kind === "flow"
    ? [response.flow.vectors.buffer as ArrayBuffer]
    : [response.frame.data.buffer as ArrayBuffer];
}
