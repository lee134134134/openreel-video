# MediaPipe selfie-segmentation models (local cache)

`packages/core/src/ai/person-segmentation-worker.ts` loads MediaPipe Tasks
Vision and the selfie-segmentation models **local-first**:

- `/mediapipe-assets/vision_bundle.cjs` and `/mediapipe-assets/wasm/*`
  (served/bundled from the local `@mediapipe/tasks-vision@0.10.35` package)
- `/mediapipe-models/selfie_multiclass_256x256.tflite` (high quality, 16.4 MB)
- `/mediapipe-models/selfie_segmenter.tflite` (fast fallback, 250 KB)

If a local asset is missing (e.g. a host that does not serve these routes), the
worker falls back to the upstream CDN URLs (`unpkg.com` / `cdn.jsdelivr.net` /
`storage.googleapis.com`) unless `remoteFallback` is disabled.

## Refresh the model cache

The directory is gitignored. On a new machine run:

```bash
mkdir -p services/mediapipe/models
curl -fL --retry 3 \
  -o services/mediapipe/models/selfie_segmenter.tflite \
  https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite
curl -fL --retry 3 \
  -o services/mediapipe/models/selfie_multiclass_256x256.tflite \
  https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite
```

Override the cache directory with `MEDIAPIPE_MODELS_DIR` when running the Vite
dev/preview server.
