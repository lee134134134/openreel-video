#!/usr/bin/env bash
# Apple Silicon（M4 / M6 统一内存）ComfyUI 启动脚本。
# 固定使用 --force-fp16 --lowvram --use-pytorch-cross-attention，避免重型模型同时驻留。
# 自动读取仓库根 .env（COMFYUI_DIR）。Intel Mac 请继续用 --cpu 参数。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
eval "$(node "$ROOT/skills/video-pipeline/scripts/env.mjs" COMFYUI_DIR COMFYUI_PORT)"
DIR="${COMFYUI_DIR:-$HOME/ComfyUI}"
PORT="${COMFYUI_PORT:-8188}"
if [ ! -f "$DIR/main.py" ]; then
  echo "✖ 未找到 $DIR/main.py；请先安装 ComfyUI 或在 .env 设置 COMFYUI_DIR" >&2
  exit 1
fi
cd "$DIR"
echo "▶ ComfyUI (Apple Silicon) http://127.0.0.1:$PORT  dir=$DIR" >&2
exec .venv/bin/python main.py \
  --listen 127.0.0.1 \
  --port "$PORT" \
  --force-fp16 \
  --lowvram \
  --use-pytorch-cross-attention \
  --disable-auto-launch
