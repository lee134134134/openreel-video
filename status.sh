#!/usr/bin/env bash
# 本地服务状态总览（只读）：ComfyUI / FastMetal / API / indexTTS2 / Web
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
eval "$(node "$ROOT/skills/video-pipeline/scripts/env.mjs" PORT INDEXTTS2_PORT COMFYUI_PORT COMFYUI_BASE_URL FASTMETAL_BASE_URL WEB_PORT)"
env_val() { sed -n "s/^${1}=//p" "apps/server/.env" 2>/dev/null | head -1 | tr -d '\r' | sed 's/^"//;s/"$//'; }
SERVER_PORT="${PORT:-$(env_val PORT)}"; SERVER_PORT="${SERVER_PORT:-4000}"
TTS_PORT="${INDEXTTS2_PORT:-8787}"
COMFY="${COMFYUI_BASE_URL:-$(env_val COMFYUI_BASE_URL)}"; COMFY="${COMFY:-http://127.0.0.1:8188}"
FAST="${FASTMETAL_BASE_URL:-$(env_val FASTMETAL_BASE_URL)}"; FAST="${FAST:-http://127.0.0.1:8766}"
WEB="http://127.0.0.1:${WEB_PORT:-5173}"
fail=0
check() {
  local name="$1" url="$2"
  if curl -sf -m 2 "$url" >/dev/null 2>&1; then
    echo "✓ $name $url"
  else
    echo "✗ $name $url"
    fail=1
  fi
}
check "ComfyUI" "${COMFY%/}/system_stats"
check "FastMetal" "${FAST%/}/api/status"
check "API" "http://127.0.0.1:${SERVER_PORT}/api/health"
check "indexTTS2" "http://127.0.0.1:${TTS_PORT}/health"
check "Web" "${WEB}"
exit "$fail"
