#!/usr/bin/env bash
set -u
APP_DIR="${OPENREEL_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
LOG="/tmp/openreel-server-watchdog.log"
mkdir -p "$(dirname "$LOG")"
while true; do
  if curl -fsS --max-time 3 http://127.0.0.1:4000/api/health >/dev/null 2>&1; then
    sleep 10
    continue
  fi
  if lsof -nP -iTCP:4000 -sTCP:LISTEN >/dev/null 2>&1; then
    sleep 10
    continue
  fi
  echo "$(date '+%F %T') server down, restarting..." >> "$LOG"
  cd "$APP_DIR/apps/server" || exit 1
  nohup node -r ts-node/register/transpile-only src/main.ts >> /tmp/openreel-server-dev.log 2>&1 &
  echo "$(date '+%F %T') restarted pid=$!" >> "$LOG"
  sleep 20
done
