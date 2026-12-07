#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
VENV="$DIR/.venv"
PY=${PYTHON_BIN:-python3}
echo "== OpenReel motion (2.5D parallax) setup =="
if [ ! -d "$VENV" ]; then
  "$PY" -m venv "$VENV"
fi
"$VENV/bin/python" -m pip install --upgrade pip >/dev/null
"$VENV/bin/python" -m pip install --upgrade "numpy>=1.24,<3" "opencv-python-headless>=4.8,<5" "onnxruntime>=1.17,<2" || {
  echo "[warn] onnxruntime install failed; will use pseudo-depth fallback"
  "$VENV/bin/python" -m pip install --upgrade "numpy>=1.24,<3" "opencv-python-headless>=4.8,<5"
}
mkdir -p "$DIR/models"
# MiDaS small ONNX (~67MB) - optional, improves parallax quality. GitHub is reachable.
MODEL="$DIR/models/midas_small.onnx"
if [ ! -f "$MODEL" ]; then
  echo "[get] MiDaS small ONNX depth model"
  curl -L --fail --retry 2 --connect-timeout 20 -o "$MODEL.part" \
    "https://github.com/isl-org/MiDaS/releases/download/v2_1/model-small.onnx" && mv "$MODEL.part" "$MODEL" || {
      rm -f "$MODEL.part"; echo "[warn] depth model download failed; pseudo-depth fallback will be used"
    }
fi
"$VENV/bin/python" -c "import cv2,numpy; print('cv2',cv2.__version__,'numpy',numpy.__version__)"
"$VENV/bin/python" -c "import onnxruntime as ort; print('onnxruntime',ort.__version__)" || echo "onnxruntime not installed (ok)"
echo "done. Set PYTHON_BIN=$VENV/bin/python to use this env."
