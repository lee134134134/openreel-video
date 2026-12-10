#!/bin/bash
# OpenVideo - Local Development Start Script

set -e

echo "=== OpenVideo - Dev Setup ==="

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  pnpm install
fi

# Build WASM modules if not built
if [ ! -f "packages/core/src/wasm/fft/build/fft.wasm" ] || \
   [ ! -f "packages/core/src/wasm/wav/build/wav.wasm" ] || \
   [ ! -f "packages/core/src/wasm/beat-detection/build/beat.wasm" ]; then
  echo "Building WASM modules..."
  pnpm build:wasm
fi

# Start indexTTS2 (only TTS) if not already up.
INDEXTTS_PORT="${INDEXTTS2_PORT:-8787}"
if ! curl -sf -m 2 "http://127.0.0.1:${INDEXTTS_PORT}/health" >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1 && [ -f "services/indextts2/checkpoints/config.yaml" ]; then
    echo "Starting indexTTS2 container on 127.0.0.1:${INDEXTTS_PORT}..."
    ( cd services/indextts2 && INDEXTTS2_PORT="${INDEXTTS_PORT}" docker compose up -d >/tmp/openvideo-indextts2.log 2>&1 )
  elif [ -x "services/indextts2/.venv/bin/python" ]; then
    echo "Starting indexTTS2 fallback on 127.0.0.1:${INDEXTTS_PORT}..."
    ( cd services/indextts2 && nohup ./.venv/bin/python serve.py --host 127.0.0.1 --port "${INDEXTTS_PORT}" >/tmp/openvideo-indextts2.log 2>&1 & )
  else
    echo "indexTTS2 not ready; run services/indextts2/setup.sh and docker compose up -d --build."
  fi
fi

# Start local ComfyUI when the server config enables it. Character anchor
# images and I2V/FLF2V video both go through its HTTP API; if it is down every
# call fails with "fetch failed".
COMFY_BASE="${COMFYUI_BASE_URL:-$(sed -n 's/^COMFYUI_BASE_URL=//p' apps/server/.env 2>/dev/null | head -1)}"
COMFY_ENABLED="${COMFYUI_ENABLED:-$(sed -n 's/^COMFYUI_ENABLED=//p' apps/server/.env 2>/dev/null | head -1)}"
COMFY_PROVIDER="$(sed -n 's/^VIDEOGEN_PROVIDER=//p' apps/server/.env 2>/dev/null | head -1)"
if [ -n "$COMFY_BASE" ] || [ "$COMFY_ENABLED" = "1" ] || [ "$COMFY_PROVIDER" = "comfyui" ]; then
  COMFY_BASE="${COMFY_BASE:-http://127.0.0.1:8188}"
  COMFY_PORT="$(printf '%s' "$COMFY_BASE" | sed -nE 's#.*:([0-9]+)/*$#\1#p')"
  COMFY_PORT="${COMFY_PORT:-8188}"
  COMFY_DIR="${COMFYUI_DIR:-$HOME/ComfyUI-openreel}"
  COMFY_ARGS="${COMFYUI_ARGS:---cpu --disable-auto-launch}"
  if ! curl -sf -m 2 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1; then
    if [ -x "$COMFY_DIR/.venv/bin/python" ]; then
      echo "Starting ComfyUI on ${COMFY_BASE}..."
      ( cd "$COMFY_DIR" && nohup .venv/bin/python main.py --listen 127.0.0.1 --port "${COMFY_PORT}" ${COMFY_ARGS} >/tmp/openvideo-comfyui.log 2>&1 & )
      # CPU builds import torch for ~20s before the API answers.
      for _ in $(seq 1 60); do
        curl -sf -m 1 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1 && break
        sleep 1
      done
      if ! curl -sf -m 1 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1; then
        echo "ComfyUI did not answer yet; see /tmp/openvideo-comfyui.log"
      fi
    else
      echo "ComfyUI not installed at ${COMFY_DIR}; run scripts/setup-comfyui-intel-mac.sh"
    fi
  fi
fi

# Start the API server (AI Studio, videogen, TTS, render, publish) unless it is
# already answering.
SERVER_PORT="$(sed -n 's/^PORT=//p' apps/server/.env 2>/dev/null | head -1)"
SERVER_PORT="${SERVER_PORT:-4000}"
if ! curl -sf -m 2 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1; then
  if [ -f "apps/server/.env" ]; then
    echo "Starting API server on http://localhost:${SERVER_PORT}/api ..."
    ( cd apps/server && nohup pnpm dev >/tmp/openvideo-server.log 2>&1 & )
    for _ in $(seq 1 20); do
      curl -sf -m 1 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1 && break
      sleep 1
    done
    if ! curl -sf -m 1 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1; then
      echo "API server did not answer yet; see /tmp/openvideo-server.log"
    fi
  else
    echo "apps/server/.env missing: cp apps/server/.env.example apps/server/.env (skipping API server)."
  fi
fi

echo "Starting dev server at http://localhost:5174"
pnpm dev --port 5174
