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
PRE="${OUTPUT%.wav}.pre.wav"
trap 'rm -f "$TMP" "$PRE"' EXIT

# Keep 0.15 s of natural lead/tail silence; do not hard-gate the whole file.
# Order matters: with the EQ after `areverse`, this ffmpeg build produced a
# distorted, +2 dB louder signal with heavy energy above 10 kHz. EQ first is
# clean (verified with astats: 10 kHz+ stays ~-54 dB like the source).
TRIM="silenceremove=start_periods=1:start_silence=0.15:start_threshold=-45dB"
FILTER="highpass=f=60,lowpass=f=12000,$TRIM,areverse,$TRIM,areverse"

ffmpeg -y -hide_banner -loglevel error -i "$INPUT" \
  -af "$FILTER" -ac 1 -ar 24000 -c:a pcm_s16le "$PRE"

# Two-pass loudnorm: dynamic (single-pass) mode pumps the noise floor up and
# reshapes the spectrum, and the clone copies whatever envelope it is given.
# Measure once, then apply one linear gain so the reference keeps its true
# timbre and dynamics.
MEASURE="$(ffmpeg -hide_banner -nostats -i "$PRE" \
  -af "loudnorm=I=-18:TP=-2:LRA=7:print_format=json" -f null - 2>&1 \
  | sed -n '/{/,/}/p' | tr -d '\r')"
mval() { printf '%s\n' "$MEASURE" | sed -n "s/.*\"$1\" *: *\"\([0-9.-]*\)\".*/\1/p"; }
M_I="$(mval input_i)"; M_TP="$(mval input_tp)"; M_LRA="$(mval input_lra)"
M_TH="$(mval input_thresh)"; M_OFF="$(mval target_offset)"

ffmpeg -y -hide_banner -loglevel error -i "$PRE" \
  -af "loudnorm=I=-18:TP=-2:LRA=7:measured_I=${M_I}:measured_TP=${M_TP}:measured_LRA=${M_LRA}:measured_thresh=${M_TH}:offset=${M_OFF}:linear=true,atrim=0:10,asetpts=N/SR/TB" \
  -ac 1 -ar 24000 -c:a pcm_s16le "$TMP"

if [ -f "$OUTPUT" ]; then
  cp -f "$OUTPUT" "$OUTPUT.bak"
fi
mv -f "$TMP" "$OUTPUT"

# Effective bandwidth: zero-shot cloning copies the reference's spectral
# envelope, so a reference that was recorded at 16 kHz (8 kHz bandwidth) and
# upsampled produces a dull, muffled voice no matter how good the text is.
# A 2-pole highpass leaks too much for this (MP3 noise above a cliff reads as
# "content"), so measure the average PSD and find where it really ends.
bandwidth_hz() {
  python3 - "$1" <<'PY'
import subprocess, sys
try:
    import numpy as np
except Exception:
    print("?"); sys.exit()
x = np.frombuffer(subprocess.run(
    ["ffmpeg", "-v", "error", "-i", sys.argv[1], "-f", "f32le", "-ac", "1", "-ar", "48000", "-"],
    capture_output=True).stdout, dtype=np.float32)
if x.size < 8192:
    print("?"); sys.exit()
n = 8192; win = np.hanning(n); acc = np.zeros(n // 2 + 1); cnt = 0
for i in range(0, len(x) - n, n // 2):
    acc += np.abs(np.fft.rfft(x[i:i + n] * win)) ** 2; cnt += 1
if not cnt:
    print("?"); sys.exit()
acc /= cnt
freqs = np.fft.rfftfreq(n, 1 / 48000)
db = 10 * np.log10(acc + 1e-20); db -= db.max()
below = db < -50
start = int(np.searchsorted(freqs, 3000))
cut = None
for j in range(start, len(db) - 20):
    if below[j:j + 20].all():
        cut = freqs[j - 1] if j > start else freqs[j]
        break
print("%.0f" % (cut if cut is not None else freqs[-1]))
PY
}

DURATION="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$OUTPUT" 2>/dev/null || echo "?")"
BW="$(bandwidth_hz "$OUTPUT")"
echo "参考音色已写入: $OUTPUT (${DURATION}s, 有效带宽 ≈ ${BW} Hz)"
if [ "$BW" != "?" ] && [ "$BW" -lt 9000 ] 2>/dev/null; then
  echo
  echo "⚠️  带宽检查未通过：这段参考音色几乎没有 9 kHz 以上的内容（有效带宽 ≈ ${BW} Hz），"
  echo "    克隆出来的人声会明显发闷（典型原因是 16 kHz 录音被上采样）。"
  echo "    请换一段更清晰、宽带的录音重新生成，例如手机近距离录音或录音笔。"
elif [ "$BW" != "?" ] && [ "$BW" -lt 10000 ] 2>/dev/null; then
  echo "注意：参考音高频偏少（有效带宽 ≈ ${BW} Hz），合成结果可能偏闷。"
else
  echo "带宽检查通过（或不可用）。"
fi
echo
echo "如果 indexTTS2 正在运行，请重启一次以清除旧音色缓存:"
echo "  cd \"$SCRIPT_DIR\" && docker compose restart indextts2"
