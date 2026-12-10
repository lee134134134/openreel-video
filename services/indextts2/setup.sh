#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PYTHON_BIN="${PYTHON_BIN:-python3}"
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  echo "python3 not found" >&2
  exit 1
fi

if [ ! -d .venv ]; then
  "$PYTHON_BIN" -m venv .venv
fi
source .venv/bin/activate
pip install --upgrade pip >/dev/null
# Host-side helper only: HTTP service for the macOS say fallback + model
# management. The real indexTTS2 model runs in Docker (see README).
pip install fastapi "uvicorn[standard]" pydantic huggingface-hub python-dotenv >/dev/null

# Mark ready for OpenReel adapter discovery.
touch .ready

echo "indexTTS2 helper environment ready."
echo "Real model: docker compose up -d --build  (see README)"
echo "Fallback:   .venv/bin/python serve.py --host 127.0.0.1 --port 8787"
