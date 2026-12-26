/**
 * Deterministic PageShot evaluation contract.
 *
 * A PageShot is a declarative, time-addressed state timeline designed for
 * HTML/JavaScript based "page shots". Evaluation MUST be a pure function of
 * (scene, time): no wall-clock, randomness, or hidden mutable state, so a page
 * exposing `window.__pageShot.frame(t)` can be rendered frame-by-frame
 * reproducibly by any capture backend (or tested headless).
 *
 * This is an independent implementation (OpenReel spike); it does not copy
 * film.html or any OpenFilm runtime code.
 */

export const PAGESHOT_BRIDGE_GLOBAL = "__pageShot";

export type PageShotPrimitive = string | number | boolean | null;
export type PageShotValue =
  | PageShotPrimitive
  | PageShotValue[]
  | { [key: string]: PageShotValue };

export interface PageShotKeyframe {
  /** Time in seconds, must be >= 0 and <= scene.duration. First keyframe must be at 0. */
  at: number;
  /** Declarative state applied from this keyframe until the next one. */
  state: Record<string, PageShotValue>;
  /** Interpolation toward the next keyframe (numeric fields only). Default "linear". */
  ease?: "linear" | "step";
}

export interface PageShotScene {
  id?: string;
  /** Total duration in seconds (> 0). */
  duration: number;
  /** Frames per second (> 0). */
  fps: number;
  width: number;
  height: number;
  /** Starting variables merged into keyframe state (keyframes override). */
  variables?: Record<string, PageShotValue>;
  /** Sorted keyframes; first at 0, strictly increasing `at`. */
  keyframes: PageShotKeyframe[];
}

export interface PageShotFrame {
  time: number;
  width: number;
  height: number;
  state: Record<string, PageShotValue>;
}

export interface PageShotBridge {
  readonly duration: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  frame(time: number): PageShotFrame;
}

export class PageShotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageShotValidationError";
  }
}

function isFinitePositive(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPlainRecord(value: unknown): value is Record<string, PageShotValue> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validatePageShotScene(scene: PageShotScene): void {
  if (!scene || typeof scene !== "object") {
    throw new PageShotValidationError("scene must be an object");
  }
  if (!isFinitePositive(scene.duration)) {
    throw new PageShotValidationError("scene.duration must be a positive number");
  }
  if (!isFinitePositive(scene.fps)) {
    throw new PageShotValidationError("scene.fps must be a positive number");
  }
  if (!Number.isInteger(scene.width) || scene.width <= 0 || !Number.isInteger(scene.height) || scene.height <= 0) {
    throw new PageShotValidationError("scene.width/height must be positive integers");
  }
  if (scene.variables !== undefined && !isPlainRecord(scene.variables)) {
    throw new PageShotValidationError("scene.variables must be an object");
  }
  if (!Array.isArray(scene.keyframes) || scene.keyframes.length === 0) {
    throw new PageShotValidationError("scene.keyframes must be a non-empty array");
  }
  let previousAt = -1;
  for (const [index, keyframe] of scene.keyframes.entries()) {
    if (!keyframe || typeof keyframe !== "object") {
      throw new PageShotValidationError(`keyframes[${index}] must be an object`);
    }
    if (typeof keyframe.at !== "number" || !Number.isFinite(keyframe.at)) {
      throw new PageShotValidationError(`keyframes[${index}].at must be a finite number`);
    }
    if (keyframe.at < 0 || keyframe.at > scene.duration) {
      throw new PageShotValidationError(`keyframes[${index}].at must be within [0, duration]`);
    }
    if (keyframe.at <= previousAt) {
      throw new PageShotValidationError("keyframes must be strictly increasing by at");
    }
    if (index === 0 && keyframe.at !== 0) {
      throw new PageShotValidationError("first keyframe must be at 0");
    }
    if (!isPlainRecord(keyframe.state)) {
      throw new PageShotValidationError(`keyframes[${index}].state must be an object`);
    }
    if (keyframe.ease !== undefined && keyframe.ease !== "linear" && keyframe.ease !== "step") {
      throw new PageShotValidationError(`keyframes[${index}].ease must be "linear" or "step"`);
    }
    previousAt = keyframe.at;
  }
}

function cloneValue<T extends PageShotValue>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneValue(entry)) as T;
  }
  if (value && typeof value === "object") {
    const copy: Record<string, PageShotValue> = {};
    for (const key of Object.keys(value)) {
      copy[key] = cloneValue((value as Record<string, PageShotValue>)[key]);
    }
    return copy as T;
  }
  return value;
}

function lerp(from: number, to: number, alpha: number): number {
  return from + (to - from) * alpha;
}

/**
 * Evaluate the deterministic frame state at `time` (seconds).
 * Times outside [0, duration] are clamped to the nearest boundary.
 */
export function evaluatePageShot(scene: PageShotScene, time: number): PageShotFrame {
  validatePageShotScene(scene);
  if (typeof time !== "number" || !Number.isFinite(time)) {
    throw new PageShotValidationError("time must be a finite number");
  }
  const clampedTime = Math.min(scene.duration, Math.max(0, time));

  let prevIndex = 0;
  for (let i = 0; i < scene.keyframes.length; i += 1) {
    if (scene.keyframes[i].at <= clampedTime) {
      prevIndex = i;
    } else {
      break;
    }
  }
  const prev = scene.keyframes[prevIndex];
  const next = scene.keyframes[prevIndex + 1];
  const base: Record<string, PageShotValue> = {};
  if (scene.variables) {
    for (const key of Object.keys(scene.variables)) {
      base[key] = cloneValue(scene.variables[key]);
    }
  }
  for (const key of Object.keys(prev.state)) {
    base[key] = cloneValue(prev.state[key]);
  }

  if (next && prev.ease !== "step") {
    const span = next.at - prev.at;
    const alpha = span > 0 ? (clampedTime - prev.at) / span : 1;
    for (const key of Object.keys(prev.state)) {
      const from = prev.state[key];
      const to = next.state[key];
      if (typeof from === "number" && typeof to === "number") {
        base[key] = lerp(from, to, alpha);
      }
    }
  }

  return {
    time: clampedTime,
    width: scene.width,
    height: scene.height,
    state: base,
  };
}

/** Frame timestamps for a fixed-rate capture: i / fps for i in [0, frameCount). */
export function samplePageShotFrameTimes(scene: PageShotScene): number[] {
  validatePageShotScene(scene);
  const frameCount = Math.round(scene.duration * scene.fps);
  if (frameCount < 1) {
    throw new PageShotValidationError("scene duration*fps must yield at least one frame");
  }
  return Array.from({ length: frameCount }, (_, index) => index / scene.fps);
}

/** Deterministic JSON serialization (object keys sorted) for hashing/comparison. */
export function serializePageShotFrame(frame: PageShotFrame): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((entry) => canonical(entry));
    if (value && typeof value === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        sorted[key] = canonical((value as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return value;
  };
  return JSON.stringify(canonical(frame));
}

/** Create a pure runtime bridge implementing the `frame(t)` contract. */
export function createPageShotBridge(scene: PageShotScene): PageShotBridge {
  validatePageShotScene(scene);
  const frameCount = samplePageShotFrameTimes(scene).length;
  return {
    duration: scene.duration,
    fps: scene.fps,
    width: scene.width,
    height: scene.height,
    frameCount,
    frame(time: number): PageShotFrame {
      return evaluatePageShot(scene, time);
    },
  };
}

/**
 * Install `target.__pageShot` for HTML/JS pages. Page scripts can call
 * `window.__pageShot.frame(t)` to obtain the deterministic state at time t.
 * Returns a cleanup function that restores the previous value.
 */
export function installPageShotBridge(
  target: Record<string, unknown>,
  scene: PageShotScene,
): () => void {
  const previous = target[PAGESHOT_BRIDGE_GLOBAL];
  const hadPrevious = Object.prototype.hasOwnProperty.call(target, PAGESHOT_BRIDGE_GLOBAL);
  target[PAGESHOT_BRIDGE_GLOBAL] = createPageShotBridge(scene);
  return () => {
    if (hadPrevious) {
      target[PAGESHOT_BRIDGE_GLOBAL] = previous;
    } else {
      delete target[PAGESHOT_BRIDGE_GLOBAL];
    }
  };
}
