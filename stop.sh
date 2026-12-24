#!/usr/bin/env bash
# 停止本项目的本地服务（按端口定位进程，不触碰其他项目的 Docker 容器）。
# 用法: ./stop.sh [--all]   --all 同时停止由本项目启动的 Postgres/indexTTS2 Docker 容器
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
eval "$(node "$ROOT/skills/video-pipeline/scripts/env.mjs" PORT COMFYUI_PORT FASTMETAL_BASE_URL WEB_PORT)"
env_val() { sed -n "s/^${1}=//p" "apps/server/.env" 2>/dev/null | head -1 | tr -d '\r' | sed 's/^"//;s/"$//'; }
SERVER_PORT="${PORT:-$(env_val PORT)}"; SERVER_PORT="${SERVER_PORT:-4000}"
COMFY="${COMFYUI_PORT:-8188}"
FAST_PORT="$(printf '%s' "${FASTMETAL_BASE_URL:-$(env_val FASTMETAL_BASE_URL)}" | sed -nE 's#.*:([0-9]+)/*$#\1#p')"; FAST_PORT="${FAST_PORT:-8766}"
WEB_PORT="${WEB_PORT:-5173}"

kill_port() {
  local name="$1" port="$2"
  local pids
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -z "$pids" ]; then
    echo "· $name :$port 未运行"
    return
  fi
  echo "■ 停止 $name :$port (pid $pids)"
  kill $pids 2>/dev/null || true
  sleep 1
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  [ -n "$pids" ] && kill -9 $pids 2>/dev/null || true
}

kill_port "Web" "$WEB_PORT"
kill_port "API" "$SERVER_PORT"
kill_port "FastMetal" "$FAST_PORT"
kill_port "ComfyUI" "$COMFY"

if [ "${1:-}" = "--all" ]; then
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -q 'indextts2'; then
    echo "■ 停止 indexTTS2 容器"
    ( cd services/indextts2 && docker compose stop >/dev/null 2>&1 || true )
  fi
fi
