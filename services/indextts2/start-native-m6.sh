#!/usr/bin/env bash
set -euo pipefail

# Native macOS (M6/Apple Silicon) launcher for indexTTS2.
# Runs outside Docker so MPS can be used (Docker on macOS cannot pass through Metal).
#
# Prereqs (one-time, requires user confirmation):
#   cd services/indextts2
#   python3 -m venv .venv
#   source .venv/bin/activate
#   # install index-tts deps per upstream README (network/download; confirm first)
#   # pip install -e .  OR  uv sync --all-extras
#   # M6 ASR text-verification gate (recommended):
#   pip install mlx-whisper
#
# Usage:
#   bash services/indextts2/start-native-m6.sh
#   INDEXTTS2_DEVICE=cpu bash services/indextts2/start-native-m6.sh   # fallback

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
VENV="${VENV:-$DIR/.venv}"
PY="$VENV/bin/python"
HOST="${INDEXTTS2_HOST:-127.0.0.1}"
PORT="${INDEXTTS2_PORT:-8787}"

if [ ! -x "$PY" ]; then
  echo "[indextts2-native] missing venv python: $PY" >&2
  echo "Create it first (requires confirmation): python3 -m venv $DIR/.venv && source $DIR/.venv/bin/activate && pip install mlx-whisper" >&2
  echo "Then install index-tts deps per services/indextts2/README.md" >&2
  exit 1
fi

# auto: prefer MPS on M6, serve.py will auto-fallback to CPU on MPS OOM.
export INDEXTTS2_DEVICE="${INDEXTTS2_DEVICE:-auto}"
export INDEXTTS2_MODEL_DIR="${INDEXTTS2_MODEL_DIR:-$DIR/checkpoints}"
export INDEXTTS2_CFG_PATH="${INDEXTTS2_CFG_PATH:-$DIR/checkpoints/config.yaml}"
export INDEXTTS2_VOICES_DIR="${INDEXTTS2_VOICES_DIR:-$DIR/voices}"
export INDEXTTS2_REF_AUDIO="${INDEXTTS2_REF_AUDIO:-$DIR/samples/reference.wav}"
export INDEXTTS2_LANG="${INDEXTTS2_LANG:-ZH}"
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"
export OMP_NUM_THREADS="${OMP_NUM_THREADS:-4}"
export MKL_NUM_THREADS="${MKL_NUM_THREADS:-4}"
# Keep index-tts local cache inside checkpoints to avoid polluting home.
export HF_HOME="${HF_HOME:-$DIR/checkpoints/hf_cache}"

echo "[indextts2-native] device=$INDEXTTS2_DEVICE host=$HOST port=$PORT"
echo "[indextts2-native] model=$INDEXTTS2_MODEL_DIR"
exec "$PY" "$DIR/serve.py" --host "$HOST" --port "$PORT"
