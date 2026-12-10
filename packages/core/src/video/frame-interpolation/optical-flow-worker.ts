/// <reference lib="webworker" />

import { serveRpc, type RpcWorkerScope } from "../../workers/rpc";
import {
  opticalFlowTransferables,
  runOpticalFlowTask,
  type OpticalFlowRequest,
  type OpticalFlowResponse,
} from "./optical-flow-tasks";

serveRpc(
  self as unknown as RpcWorkerScope<OpticalFlowRequest, OpticalFlowResponse>,
  runOpticalFlowTask,
  { transfer: opticalFlowTransferables },
);
