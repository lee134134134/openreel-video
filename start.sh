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
  if [ -x "services/indextts2/.venv/bin/python" ]; then
    echo "Starting indexTTS2 on 127.0.0.1:${INDEXTTS_PORT}..."
    ( cd services/indextts2 && nohup ./.venv/bin/python serve.py --host 127.0.0.1 --port "${INDEXTTS_PORT}" >/tmp/openvideo-indextts2.log 2>&1 & )
  else
    echo "indexTTS2 venv missing; run services/indextts2/setup.sh first (python3)."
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
