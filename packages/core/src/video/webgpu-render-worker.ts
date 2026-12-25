/// <reference lib="webworker" />
import { WebGPURenderer } from "./webgpu-renderer-impl";
import { serializeWorkerLayer, type WebGPUWorkerRequest, type WebGPUWorkerResponse } from "./webgpu-worker-renderer";

let renderer: WebGPURenderer | null = null;
let canvas: OffscreenCanvas | null = null;

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WebGPUWorkerRequest>) => void) | null;
  postMessage: (message: WebGPUWorkerResponse, transfer?: Transferable[]) => void;
};

async function handle(request: WebGPUWorkerRequest): Promise<WebGPUWorkerResponse> {
  if (request.type === "init") {
    canvas = new OffscreenCanvas(request.width, request.height);
    renderer = new WebGPURenderer({
      canvas,
      width: request.width,
      height: request.height,
    });
    const ok = await renderer.initialize();
    if (!ok) {
      renderer.destroy();
      renderer = null;
      return { id: request.id, ok: false, error: "WebGPU worker initialization failed" };
    }
    return { id: request.id, ok: true, type: "init" };
  }
  if (request.type === "render") {
    if (!renderer) return { id: request.id, ok: false, error: "renderer not initialized" };
    renderer.beginFrame();
    const textures: Array<GPUTexture | ImageBitmap> = [];
    for (const layer of request.layers) {
      const serialized = serializeWorkerLayer(layer);
      const texture = renderer.createTextureFromImage(serialized.bitmap);
      textures.push(texture);
      renderer.renderLayer({
        texture,
        transform: serialized.transform,
        effects: serialized.effects,
        opacity: serialized.opacity,
        borderRadius: serialized.borderRadius,
      });
    }
    const frame = await renderer.endFrame();
    for (const texture of textures) renderer.releaseTexture(texture);
    return { id: request.id, ok: true, type: "render", frame };
  }
  renderer?.destroy();
  renderer = null;
  canvas = null;
  return { id: request.id, ok: true, type: "dispose" };
}

scope.onmessage = (event) => {
  void handle(event.data)
    .then((response) => {
      if (response.ok && response.type === "render") {
        scope.postMessage(response, [response.frame]);
      } else {
        scope.postMessage(response);
      }
    })
    .catch((error) => {
      scope.postMessage({
        id: event.data.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
};
