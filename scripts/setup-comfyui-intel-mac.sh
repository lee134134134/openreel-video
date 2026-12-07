#!/usr/bin/env bash
set -euo pipefail
# Setup ComfyUI for Intel macOS (CPU-only). This is BEST-EFFORT on Intel Macs.
# Real-time/fast video generation requires Apple Silicon or NVIDIA GPU.
# For this Intel Mac, use this for keyframe images (SD 1.5/SDXL Turbo) and
# short AnimateDiff experiments; expect minutes per generation.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${COMFYUI_DIR:-$HOME/ComfyUI-openreel}"
PY=${PYTHON_BIN:-python3}

echo "== ComfyUI (Intel Mac CPU) setup =="
echo "Dest: $DEST"
if [ ! -d "$DEST/.git" ]; then
  git clone https://github.com/comfyanonymous/ComfyUI.git "$DEST"
fi
cd "$DEST"
# Use a known-stable tag; master may require newer torch than macOS x86_64 provides.
git fetch --tags
git checkout v0.3.27 || true

if [ ! -d .venv ]; then "$PY" -m venv .venv; fi
. .venv/bin/activate
python -m pip install --upgrade pip
# macOS x86_64 CPU torch (latest available on PyPI is 2.2.2)
python -m pip install 'torch==2.2.2' 'torchvision==0.17.2' 'torchaudio==2.2.2' || \
  python -m pip install torch torchvision torchaudio
python -m pip install -r requirements.txt

# Useful custom nodes for image->video / helpers
mkdir -p custom_nodes
[ -d custom_nodes/ComfyUI-VideoHelperSuite ] || git clone https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite.git custom_nodes/ComfyUI-VideoHelperSuite || true
[ -d custom_nodes/ComfyUI-AnimateDiff-Evolved ] || git clone https://github.com/Kosinkadink/ComfyUI-AnimateDiff-Evolved.git custom_nodes/ComfyUI-AnimateDiff-Evolved || true

echo ""
echo "Next: download models (see scripts/download-comfyui-models.sh) then run:"
echo "  cd $DEST && .venv/bin/python main.py --listen 127.0.0.1 --port 8188 --cpu"
echo "Then set in apps/server/.env: COMFYUI_BASE_URL=http://127.0.0.1:8188"
