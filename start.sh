#!/bin/bash
# RunReel Video - 本地开发一键启动脚本（支持 Apple Silicon / M6 32GB 方案）
# 用法:
#   ./start.sh                 启动全部本地服务（缺什么起什么）
#   ./start.sh --check-only    只做健康探活，不启动任何服务
#   ./start.sh --no-web        启动后端服务，不启动 Web dev server

set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

# ---- 统一环境加载：根 .env（COMFYUI_DIR 等）+ apps/server/.env（FFMPEG_PATH 等） ----
# 用 env.mjs 解析并输出安全的单引号 export，避免 shell source 执行 .env 里的特殊字符。
eval "$(node "skills/video-pipeline/scripts/env.mjs" \
  COMFYUI_DIR COMFYUI_PORT COMFYUI_RESTART_CMD COMFYUI_BASE_URL COMFYUI_ENABLED \
  VIDEOGEN_PROVIDER FASTMETAL_HOME FASTMETAL_BASE_URL FASTMETAL_ENABLED FASTMETAL_FAST \
  INDEXTTS2_PORT PORT POSTGRES_PORT WEB_PORT HF_ENDPOINT HF_HUB_OFFLINE)"
server_env_value() {
  sed -n "s/^${1}=//p" "apps/server/.env" 2>/dev/null | head -1 | tr -d '\r' | sed 's/^"//;s/"$//'
}

MODE="start"
NO_WEB=0
for arg in "$@"; do
  case "$arg" in
    --check-only) MODE="check" ;;
    --no-web) NO_WEB=1 ;;
    -h|--help)
      echo "用法: $0 [--check-only] [--no-web]"
      exit 0
      ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

SERVER_PORT="$(server_env_value PORT)"; SERVER_PORT="${SERVER_PORT:-4000}"
INDEXTTS_PORT="${INDEXTTS2_PORT:-8787}"
COMFY_BASE="$(server_env_value COMFYUI_BASE_URL)"; COMFY_BASE="${COMFY_BASE:-${COMFYUI_BASE_URL:-http://127.0.0.1:8188}}"
COMFY_ENABLED="$(server_env_value COMFYUI_ENABLED)"; COMFY_ENABLED="${COMFY_ENABLED:-${COMFYUI_ENABLED:-}}"
COMFY_PROVIDER="$(server_env_value VIDEOGEN_PROVIDER)"; COMFY_PROVIDER="${COMFY_PROVIDER:-${VIDEOGEN_PROVIDER:-}}"
COMFY_PORT="$(printf '%s' "$COMFY_BASE" | sed -nE 's#.*:([0-9]+)/*$#\1#p')"; COMFY_PORT="${COMFY_PORT:-8188}"
FASTMETAL_BASE="${FASTMETAL_BASE_URL:-$(server_env_value FASTMETAL_BASE_URL)}"
FASTMETAL_BASE="${FASTMETAL_BASE:-http://127.0.0.1:8766}"
FASTMETAL_PORT="$(printf '%s' "$FASTMETAL_BASE" | sed -nE 's#.*:([0-9]+)/*$#\1#p')"; FASTMETAL_PORT="${FASTMETAL_PORT:-8766}"
FASTMETAL_HOME="${FASTMETAL_HOME:-/Volumes/HD/FastMetal}"
WEB_PORT="${WEB_PORT:-5173}"
ARCH="$(uname -m)"

health_check() {
  local name="$1" url="$2"
  if curl -sf -m 2 "$url" >/dev/null 2>&1; then
    echo "✓ $name: $url"
    return 0
  fi
  echo "✗ $name: $url 不可达"
  return 1
}

run_health_checks() {
  local failed=0
  health_check "ComfyUI" "${COMFY_BASE%/}/system_stats" || failed=1
  health_check "FastMetal" "${FASTMETAL_BASE%/}/api/status" || failed=1
  health_check "API server" "http://127.0.0.1:${SERVER_PORT}/api/health" || failed=1
  health_check "indexTTS2" "http://127.0.0.1:${INDEXTTS_PORT}/health" || failed=1
  if [ "$failed" -ne 0 ]; then
    echo "修复建议: 重新运行 ./start.sh 启动缺失服务；或运行 node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict 查看详情。"
  fi
  return "$failed"
}

if [ "$MODE" = "check" ]; then
  run_health_checks
  exit $?
fi

echo "=== RunReel Video - Dev Setup (${ARCH}) ==="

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

# ---- PostgreSQL (API 依赖 5434；容器已存在但停止时也要拉起) ----
PG_PORT="${POSTGRES_PORT:-5434}"
if ! nc -z 127.0.0.1 "$PG_PORT" >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    echo "Starting PostgreSQL on 127.0.0.1:${PG_PORT}..."
    ( cd "$ROOT" && POSTGRES_PORT="$PG_PORT" docker compose up -d postgres >/tmp/runreel-postgres.log 2>&1 ) || true
    for _ in $(seq 1 20); do
      nc -z 127.0.0.1 "$PG_PORT" >/dev/null 2>&1 && break
      sleep 1
    done
    if ! nc -z 127.0.0.1 "$PG_PORT" >/dev/null 2>&1; then
      echo "PostgreSQL did not answer on :${PG_PORT}; see /tmp/runreel-postgres.log"
    fi
  else
    echo "PostgreSQL not reachable on :${PG_PORT} and docker is unavailable"
  fi
fi

# ---- indexTTS2 ----
if ! curl -sf -m 2 "http://127.0.0.1:${INDEXTTS_PORT}/health" >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1 && [ -f "services/indextts2/checkpoints/config.yaml" ]; then
    echo "Starting indexTTS2 container on 127.0.0.1:${INDEXTTS_PORT}..."
    ( cd services/indextts2 && INDEXTTS2_PORT="${INDEXTTS_PORT}" docker compose up -d >/tmp/runreel-indextts2.log 2>&1 )
  elif [ -x "services/indextts2/.venv/bin/python" ]; then
    echo "Starting indexTTS2 fallback on 127.0.0.1:${INDEXTTS_PORT}..."
    ( cd services/indextts2 && nohup ./.venv/bin/python serve.py --host 127.0.0.1 --port "${INDEXTTS_PORT}" >/tmp/runreel-indextts2.log 2>&1 & )
  else
    echo "indexTTS2 not ready; run services/indextts2/setup.sh and docker compose up -d --build."
  fi
fi

# ---- ComfyUI（M6 使用 MPS 参数；Intel 继续 CPU） ----
if [ -n "$COMFY_BASE" ] || [ "$COMFY_ENABLED" = "1" ] || [ "$COMFY_PROVIDER" = "comfyui" ] || [ "$ARCH" = "arm64" ]; then
  COMFY_DIR="${COMFYUI_DIR:-$HOME/ComfyUI}"
  if [ "$ARCH" = "arm64" ]; then
    COMFY_ARGS="${COMFYUI_ARGS:---force-fp16 --lowvram --use-pytorch-cross-attention --disable-auto-launch}"
  else
    COMFY_ARGS="${COMFYUI_ARGS:---cpu --disable-auto-launch}"
  fi
  if ! curl -sf -m 2 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1; then
    if [ -x "$COMFY_DIR/.venv/bin/python" ] && [ -f "$COMFY_DIR/main.py" ]; then
      echo "Starting ComfyUI on ${COMFY_BASE} (dir=${COMFY_DIR}, args=${COMFY_ARGS})..."
      ( cd "$COMFY_DIR" && nohup .venv/bin/python main.py --listen 127.0.0.1 --port "${COMFY_PORT}" ${COMFY_ARGS} >/tmp/runreel-comfyui.log 2>&1 & )
      for _ in $(seq 1 90); do
        curl -sf -m 1 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1 && break
        sleep 1
      done
      if ! curl -sf -m 1 "${COMFY_BASE%/}/system_stats" >/dev/null 2>&1; then
        echo "ComfyUI did not answer yet; see /tmp/runreel-comfyui.log"
      fi
    else
      echo "ComfyUI not installed at ${COMFY_DIR}; set COMFYUI_DIR in .env or run skills/video-pipeline/scripts/bootstrap.mjs"
    fi
  fi
fi

# ---- FastMetal（Apple Silicon / M6 主视频引擎） ----
if [ "$ARCH" = "arm64" ] && [ -x "$FASTMETAL_HOME/.venv/bin/python" ] && [ -f "$FASTMETAL_HOME/gen_server.py" ]; then
  if ! curl -sf -m 2 "${FASTMETAL_BASE%/}/api/status" >/dev/null 2>&1; then
    echo "Starting FastMetal console on ${FASTMETAL_BASE} (home=${FASTMETAL_HOME})..."
    ( cd "$FASTMETAL_HOME" && PORT="${FASTMETAL_PORT}" nohup .venv/bin/python gen_server.py >/tmp/runreel-fastmetal.log 2>&1 & )
    for _ in $(seq 1 30); do
      curl -sf -m 1 "${FASTMETAL_BASE%/}/api/status" >/dev/null 2>&1 && break
      sleep 1
    done
    if ! curl -sf -m 1 "${FASTMETAL_BASE%/}/api/status" >/dev/null 2>&1; then
      echo "FastMetal did not answer yet; see /tmp/runreel-fastmetal.log"
    fi
  fi
fi

# ---- API server ----
if ! curl -sf -m 2 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1; then
  if [ -f "apps/server/.env" ]; then
    echo "Starting API server on http://localhost:${SERVER_PORT}/api ..."
    ( cd apps/server && nohup pnpm dev >/tmp/runreel-server.log 2>&1 & )
    for _ in $(seq 1 25); do
      curl -sf -m 1 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1 && break
      sleep 1
    done
    if ! curl -sf -m 1 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1; then
      echo "API server did not answer yet; see /tmp/runreel-server.log"
    fi
  else
    echo "apps/server/.env missing: cp apps/server/.env.example apps/server/.env (skipping API server)."
  fi
fi

run_health_checks || true

if [ "$NO_WEB" = "1" ]; then
  exit 0
fi

echo "Starting dev server at http://127.0.0.1:${WEB_PORT}"
cd apps/web
exec pnpm dev --host 127.0.0.1 --port "${WEB_PORT}"
