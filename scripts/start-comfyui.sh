#!/usr/bin/env bash
set -euo pipefail
DIR="${COMFYUI_DIR:-$HOME/ComfyUI-openreel}"
cd "$DIR"
exec .venv/bin/python main.py --listen 127.0.0.1 --port 8188 --cpu --disable-auto-launch
