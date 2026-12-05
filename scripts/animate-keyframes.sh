#!/usr/bin/env bash
# Animate existing keyframe image(s) into a 24fps MP4 using the local OpenReel server.
# Requires: API server running (default http://127.0.0.1:4000).
#
# Usage:
#   bash scripts/animate-keyframes.sh --keyframe /abs/path/frame1.png --prompt "..." [options]
#   bash scripts/animate-keyframes.sh --keyframe f1.png --keyframe f2.png --duration 4 --fps 24
#
# Options:
#   --keyframe <path>     Keyframe image path (repeatable; at least 1 required)
#   --prompt <text>       Motion/scene prompt
#   --negative <text>     Negative prompt
#   --duration <sec>      Output duration seconds (default: auto)
#   --fps <n>             Output fps (default: 24)
#   --width <px>          Output width (default: 1280)
#   --height <px>         Output height (default: 720)
#   --motion <hint>       Camera motion hint (push-in/pull-out/left/right/up/down)
#   --seed <n>            Seed for reproducible local generation
#   --server <url>        Server base URL (default: http://127.0.0.1:4000)
#   --output-name <name>  Output file name (without/with .mp4)
#
# Env:
#   OPENREEL_SERVER_URL   Default server base URL

set -euo pipefail

SERVER="${OPENREEL_SERVER_URL:-http://127.0.0.1:4000}"
PROMPT="cinematic motion, natural movement, stable camera, high quality"
NEGATIVE=""
DURATION=""
FPS=24
WIDTH=1280
HEIGHT=720
MOTION=""
SEED=""
OUTPUT_NAME=""
KEYFRAMES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keyframe) KEYFRAMES+=("$2"); shift 2 ;;
    --prompt) PROMPT="$2"; shift 2 ;;
    --negative) NEGATIVE="$2"; shift 2 ;;
    --duration) DURATION="$2"; shift 2 ;;
    --fps) FPS="$2"; shift 2 ;;
    --width) WIDTH="$2"; shift 2 ;;
    --height) HEIGHT="$2"; shift 2 ;;
    --motion) MOTION="$2"; shift 2 ;;
    --seed) SEED="$2"; shift 2 ;;
    --server) SERVER="$2"; shift 2 ;;
    --output-name) OUTPUT_NAME="$2"; shift 2 ;;
    -h|--help) sed -n '1,40p' "$0"; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ ${#KEYFRAMES[@]} -eq 0 ]]; then
  echo "Error: at least one --keyframe is required" >&2
  exit 2
fi

# Build JSON payload with python (available on macOS).
PAYLOAD=$(python3 - <<'PY' "${KEYFRAMES[@]}" "$PROMPT" "$NEGATIVE" "$DURATION" "$FPS" "$WIDTH" "$HEIGHT" "$MOTION" "$SEED" "$OUTPUT_NAME"
import json, sys
# args: keyframes..., prompt, negative, duration, fps, width, height, motion, seed, output_name
args = sys.argv[1:]
output_name = args.pop()
seed = args.pop()
motion = args.pop()
height = args.pop()
width = args.pop()
fps = args.pop()
duration = args.pop()
negative = args.pop()
prompt = args.pop()
keyframes = args
body = {
    "keyframes": keyframes,
    "prompt": prompt,
    "fps": int(fps),
    "width": int(width),
    "height": int(height),
}
if negative: body["negativePrompt"] = negative
if duration: body["durationSec"] = float(duration)
if motion: body["motion"] = motion
if seed: body["seed"] = int(seed)
if output_name: body["outputName"] = output_name
print(json.dumps(body, ensure_ascii=False))
PY
)

echo "==> Requesting animation from ${SERVER}/api/videogen/animate"
echo "    keyframes: ${#KEYFRAMES[@]}  fps=${FPS}  duration=${DURATION:-auto}"
RESP=$(curl -sS -X POST "${SERVER}/api/videogen/animate" \
  -H 'Content-Type: application/json' \
  -d "$PAYLOAD")

echo "$RESP" | python3 -m json.tool 2>/dev/null || echo "$RESP"

# Print the local output path if present.
python3 - <<'PY' "$RESP"
import json, sys
try:
    data = json.loads(sys.argv[1])
except Exception:
    sys.exit(0)
if data.get('output'):
    print('\nOutput:', data['output'])
if data.get('videoUrl'):
    print('URL:   ', data['videoUrl'])
if data.get('engine'):
    print('Engine:', data['engine'])
PY
