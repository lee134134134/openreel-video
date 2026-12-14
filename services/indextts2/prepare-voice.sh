#!/usr/bin/env bash
# Prepare a clean 3-10 s reference clip for IndexTTS2 zero-shot voice cloning.
#
# Usage:
#   ./prepare-voice.sh <input-audio-or-video> [output.wav]
#
# Default output: samples/reference.wav (the path the local service already uses).
# The script trims leading/trailing silence, removes rumble/hiss, levels the
# loudness, keeps the first 10 s and writes 24 kHz mono PCM.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INPUT="${1:-}"
OUTPUT="${2:-$SCRIPT_DIR/samples/reference.wav}"

if [ -z "$INPUT" ]; then
  echo "用法: $0 <录音或视频文件> [输出.wav]" >&2
  exit 2
fi
if [ ! -f "$INPUT" ]; then
  echo "找不到输入文件: $INPUT" >&2
  exit 2
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "需要 ffmpeg（macOS: brew install ffmpeg）" >&2
  exit 2
fi

mkdir -p "$(dirname "$OUTPUT")"
TMP="${OUTPUT%.wav}.tmp.wav"
trap 'rm -f "$TMP"' EXIT

# Keep 0.15 s of natural lead/tail silence; do not hard-gate the whole file.
TRIM="silenceremove=start_periods=1:start_silence=0.15:start_threshold=-45dB"
FILTER="$TRIM,areverse,$TRIM,areverse,highpass=f=60,lowpass=f=12000,loudnorm=I=-18:TP=-2:LRA=7,atrim=0:10,asetpts=N/SR/TB"

ffmpeg -y -hide_banner -loglevel error -i "$INPUT" \
  -af "$FILTER" -ac 1 -ar 24000 -c:a pcm_s16le "$TMP"

if [ -f "$OUTPUT" ]; then
  cp -f "$OUTPUT" "$OUTPUT.bak"
fi
mv -f "$TMP" "$OUTPUT"

DURATION="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$OUTPUT" 2>/dev/null || echo "?")"
echo "参考音色已写入: $OUTPUT (${DURATION}s)"
echo
echo "如果 indexTTS2 正在运行，请重启一次以清除旧音色缓存:"
echo "  cd \"$SCRIPT_DIR\" && docker compose restart indextts2"
