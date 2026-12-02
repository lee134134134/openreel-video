import {
  mapBlendshapes,
  landmarksToHeadPose,
  type BlendshapeCategory,
  type FaceLandmarkPoint,
  type FaceSignals,
} from "./avatar-model";

const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const VISION_WASM =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm";

export interface FaceTrackerFrame {
  signals: FaceSignals;
  /** 1 when a face is visible, 0 when tracking dropped. */
  confidence: number;
}

export interface FaceTrackerHandle {
  stop(): void;
}

/**
 * Local-only face tracking for the cartoon presenter. Nothing is uploaded:
 * MediaPipe runs in the browser and only the derived blendshapes are used.
 */
export async function startFaceTracker(
  video: HTMLVideoElement,
  onFrame: (frame: FaceTrackerFrame) => void,
): Promise<FaceTrackerHandle> {
  const { FaceLandmarker, FilesetResolver } = await import("@mediapipe/tasks-vision");
  const fileset = await FilesetResolver.forVisionTasks(VISION_WASM);
  const options = {
    baseOptions: { modelAssetPath: FACE_MODEL, delegate: "GPU" as const },
    runningMode: "VIDEO" as const,
    numFaces: 1,
    outputFaceBlendshapes: true,
  };
  let landmarker: Awaited<ReturnType<typeof FaceLandmarker.createFromOptions>>;
  try {
    landmarker = await FaceLandmarker.createFromOptions(fileset, options);
  } catch {
    // Older GPUs / blocked WebGL: CPU still keeps the expressions alive.
    landmarker = await FaceLandmarker.createFromOptions(fileset, {
      ...options,
      baseOptions: { modelAssetPath: FACE_MODEL, delegate: "CPU" },
    });
  }

  let stopped = false;
  let lastVideoTime = -1;
  let lastFrame = 0;
  const tick = (): void => {
    if (stopped) return;
    const now = performance.now();
    if (video.readyState >= 2 && video.currentTime !== lastVideoTime && now - lastFrame >= 28) {
      lastVideoTime = video.currentTime;
      lastFrame = now;
      try {
        const result = landmarker.detectForVideo(video, now);
        const landmarks = (result.faceLandmarks?.[0] ?? []) as FaceLandmarkPoint[];
        const categories = (result.faceBlendshapes?.[0]?.categories ?? []) as BlendshapeCategory[];
        if (landmarks.length) {
          const signals = {
            ...mapBlendshapes(categories),
            ...landmarksToHeadPose(landmarks),
          };
          onFrame({ signals, confidence: 1 });
        } else {
          onFrame({ signals: mapBlendshapes([]), confidence: 0 });
        }
      } catch {
        onFrame({ signals: mapBlendshapes([]), confidence: 0 });
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      try { landmarker.close(); } catch { /* already closed */ }
    },
  };
}
