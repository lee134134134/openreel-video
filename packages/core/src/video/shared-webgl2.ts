/**
 * Process-wide shared WebGL2 context (L1).
 *
 * The legacy WebGL2 effect, color-grading and motion-shader engines used to
 * create one context each, quickly exhausting the browser's 8–16 context
 * budget. They now all render through the single context owned here; callers
 * are synchronous, so sharing one drawing buffer is safe as long as each
 * render sets its own viewport/program/FBO state (and binds the default
 * framebuffer when drawing to the canvas).
 */
export type SharedWebGL2Canvas = OffscreenCanvas | HTMLCanvasElement;

export interface SharedWebGL2Context {
  readonly canvas: SharedWebGL2Canvas;
  readonly gl: WebGL2RenderingContext;
}

let shared: SharedWebGL2Context | null = null;
let createdContextCount = 0;

function createCanvas(width: number, height: number): SharedWebGL2Canvas | null {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      return new OffscreenCanvas(width, height);
    } catch {
      // Fall through to a DOM canvas when OffscreenCanvas is not constructible.
    }
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return null;
}

export function acquireSharedWebGL2Context(
  width = 1,
  height = 1,
  attributes?: WebGLContextAttributes,
): SharedWebGL2Context | null {
  if (!shared) {
    const canvas = createCanvas(width, height);
    if (!canvas) return null;
    // Match the most permissive attributes any of the engines needs:
    // preserveDrawingBuffer so readback/createImageBitmap works after draw,
    // premultiplied alpha and no antialiasing for pixel-accurate effects.
    const gl = canvas.getContext("webgl2", {
      preserveDrawingBuffer: true,
      premultipliedAlpha: true,
      alpha: true,
      antialias: false,
      ...attributes,
    }) as WebGL2RenderingContext | null;
    if (!gl) return null;
    shared = { canvas, gl };
    createdContextCount += 1;
  }
  if (width > 0 && height > 0 && (shared.canvas.width !== width || shared.canvas.height !== height)) {
    shared.canvas.width = width;
    shared.canvas.height = height;
  }
  return shared;
}

export function getSharedWebGL2Context(): SharedWebGL2Context | null {
  return shared;
}

export function getSharedWebGL2ContextCount(): number {
  return createdContextCount;
}

/** Test hook: drop the shared context without affecting the creation counter. */
export function resetSharedWebGL2ContextForTests(): void {
  shared = null;
  createdContextCount = 0;
}
