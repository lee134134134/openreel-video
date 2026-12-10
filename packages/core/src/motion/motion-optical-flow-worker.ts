/// <reference lib="webworker" />

import { serveRpc, type RpcWorkerScope } from "../workers/rpc";
import {
  runMotionOpticalFlowTask,
  type MotionOpticalFlowRequest,
  type MotionOpticalFlowResponse,
} from "./motion-optical-flow-tasks";

serveRpc(
  self as unknown as RpcWorkerScope<
    MotionOpticalFlowRequest,
    MotionOpticalFlowResponse
  >,
  runMotionOpticalFlowTask,
);
