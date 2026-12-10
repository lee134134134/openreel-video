import {
  trackOpticalFlowPath,
  trackOpticalFlowStep,
  type OpticalFlowFrame,
  type OpticalFlowOptions,
  type OpticalFlowPoint,
  type OpticalFlowSample,
} from "./motion-optical-flow";

export type MotionOpticalFlowRequest =
  | {
      kind: "step";
      previous: OpticalFlowFrame;
      next: OpticalFlowFrame;
      position: OpticalFlowPoint;
      options?: OpticalFlowOptions;
    }
  | {
      kind: "path";
      frames: readonly OpticalFlowFrame[];
      startPosition: OpticalFlowPoint;
      options?: OpticalFlowOptions;
    };

export type MotionOpticalFlowResponse =
  | { kind: "step"; sample: OpticalFlowSample }
  | { kind: "path"; samples: OpticalFlowSample[] };

/**
 * Runs one motion-tracking kernel request. Shared by the worker entry and the
 * main-thread fallback.
 */
export function runMotionOpticalFlowTask(
  request: MotionOpticalFlowRequest,
): MotionOpticalFlowResponse {
  if (request.kind === "step") {
    return {
      kind: "step",
      sample: trackOpticalFlowStep(
        request.previous,
        request.next,
        request.position,
        request.options,
      ),
    };
  }

  return {
    kind: "path",
    samples: trackOpticalFlowPath(
      request.frames,
      request.startPosition,
      request.options,
    ),
  };
}
