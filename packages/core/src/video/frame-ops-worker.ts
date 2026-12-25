/// <reference lib="webworker" />
import { executeFrameOp, type FrameOpRequest, type FrameOpResponse } from "./frame-ops";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<FrameOpRequest>) => void) | null;
  postMessage: (message: FrameOpResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = (event) => {
  const response = executeFrameOp(event.data);
  const transfer: Transferable[] = [];
  if (response.result?.kind === "buffer") transfer.push(response.result.buffer);
  scope.postMessage(response, transfer);
};
