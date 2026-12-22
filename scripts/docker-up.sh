#!/usr/bin/env bash
# One-click start of the full OpenReel stack in Docker:
# postgres + server (NestJS) + web (nginx) + indextts2 (+ optional comfyui profile).
#
# Usage:
#   ./scripts/docker-up.sh               # build if needed, then start everything
#   ./scripts/docker-up.sh --no-build    # start with existing images only
#   ./scripts/docker-up.sh --comfy      # also start the optional ComfyUI container
#
# Afterwards the whole stack is a single compose project ("openreel") in
# Docker Desktop: click the project's start button to bring every service up
# again without this script.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! docker info >/dev/null 2>&1; then
  echo "Docker daemon is not running. Start Docker Desktop first." >&2
  exit 1
fi

BUILD=1
PROFILE=()
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    --comfy) PROFILE=(--profile comfy) ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

COMPOSE=(docker compose -f docker-compose.yml)
# Intel Mac: CPU-only overrides (thread counts, ComfyUI edge limits).
if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "x86_64" ]; then
  COMPOSE+=(-f docker-compose.intel-mac.yml)
fi

# Warn early about ports already taken by host processes (a running dev server
# on :4000 or a standalone indexTTS2 on :8787 breaks the stack).
for port in "${SERVER_PORT:-4000}" "${WEB_PORT:-5174}" "${INDEXTTS2_PORT:-8787}" "${POSTGRES_PORT:-5432}"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "⚠️  port $port is already in use on the host - the container will fail to start." >&2
    echo "    Stop the host process first (or set another port in the environment)." >&2
  fi
done

if [ "$BUILD" = 1 ]; then
  "${COMPOSE[@]}" "${PROFILE[@]}" up -d --build
else
  "${COMPOSE[@]}" "${PROFILE[@]}" up -d
fi

"${COMPOSE[@]}" ps
echo
echo "Web:  http://127.0.0.1:${WEB_PORT:-5174}"
echo "API:  http://127.0.0.1:${SERVER_PORT:-4000}/api/health"
echo "Stop: docker compose down    (data stays in the openreel_data / openreel_pgdata volumes)"
