#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

if [ ! -f .env ]; then
  cp .env.docker.example .env
  echo "Created .env from .env.docker.example. Please fill OPENCODE_API_KEY then re-run."
  exit 1
fi

# 能走容器的走容器：web/server/indextts2 用 docker；ComfyUI 在 Intel Mac 建议用本机已安装版本（更稳/复用模型）。
if curl -sf -m 2 "http://127.0.0.1:8188/system_stats" >/dev/null 2>&1; then
  echo "Detected local ComfyUI on :8188 -> using host ComfyUI (no comfyui container)."
  export COMFYUI_BASE_URL="${COMFYUI_BASE_URL:-http://host.docker.internal:8188}"
  docker compose -f docker-compose.yml -f docker-compose.intel-mac.yml up -d --build
else
  echo "Local ComfyUI not detected -> starting comfyui container as well (needs models in COMFYUI_MODELS_DIR)."
  export COMFYUI_BASE_URL="http://comfyui:8188"
  docker compose -f docker-compose.yml -f docker-compose.intel-mac.yml --profile comfy up -d --build
fi

echo "Web:    http://localhost:${WEB_PORT:-5174}"
echo "Server: http://localhost:${SERVER_PORT:-4000}/api/health"
echo "TTS:    http://localhost:${INDEXTTS2_PORT:-8787}/health"
