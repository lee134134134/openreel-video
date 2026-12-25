/// <reference lib="webworker" />
import { applyMaskOp } from "./frame-ops";
import type { EffectsWorkerRequest, EffectsWorkerResponse } from "./effects-worker-client";

/**
 * Render an effects chain (CSS filter + optional alpha mask) on an
 * OffscreenCanvas. Shared by the effects worker and the inline fallback so
 * both produce identical output parameters.
 */
export async function renderEffectsBitmap(
  request: Pick<EffectsWorkerRequest, "bitmap" | "width" | "height" | "filter" | "maskAlpha">,
): Promise<ImageBitmap> {
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.floor(request.width)),
    Math.max(1, Math.floor(request.height)),
  );
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
  ctx.filter = request.filter || "none";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(request.bitmap, 0, 0, canvas.width, canvas.height);
  ctx.filter = "none";
  if (request.maskAlpha) {
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    applyMaskOp(new Uint8ClampedArray(data.data.buffer), canvas.width, canvas.height, {
      maskAlpha: new Uint8Array(request.maskAlpha),
    });
    ctx.putImageData(new ImageData(new Uint8ClampedArray(data.data.buffer), canvas.width, canvas.height), 0, 0);
  }
  return createImageBitmap(canvas, { premultiplyAlpha: "premultiply" });
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<EffectsWorkerRequest>) => void) | null;
  postMessage: (message: EffectsWorkerResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = async (event) => {
  const request = event.data;
  try {
    const bitmap = await renderEffectsBitmap(request);
    scope.postMessage({ id: request.id, ok: true, bitmap }, [bitmap]);
  } catch (error) {
    scope.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
