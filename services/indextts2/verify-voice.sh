#!/usr/bin/env bash
# Verify one IndexTTS2 clip against the listening-quality checklist:
# ending integrity, pause balance, loudness, dynamics and clipping.
#
# Usage:
#   ./verify-voice.sh                        # synthesize the fixed test text, then analyze
#   ./verify-voice.sh clip.wav               # analyze an existing clip
#   ./verify-voice.sh before.wav after.wav    # analyze two clips side by side
#
# Options (before the positional arguments):
#   --voice NAME     voice id sent to /tts (default: 男声1)
#   --url URL        service base URL (default: http://127.0.0.1:8787)
#   --out FILE       where the synthesized clip is saved
#                    (default: samples/verify-<voice>.wav)
#   --text TEXT      override the fixed test text
#
# Needs ffmpeg/ffprobe. Synthesis is CPU inference: expect minutes per clip.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VOICE="男声1"
URL="http://127.0.0.1:8787"
OUT=""
TEXT="人工智能正在改变视频创作的方式，从脚本撰写、素材检索，到配音合成、画面渲染，每一个环节都在被重新定义。OpenReel 2.0 的目标，是让一个人也能完成过去需要团队才能做的事。"

while [ $# -gt 0 ]; do
  case "$1" in
    --voice) VOICE="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --text) TEXT="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) break ;;
  esac
done

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "需要 ffmpeg/ffprobe（macOS: brew install ffmpeg）" >&2
  exit 2
fi

OUT="${OUT:-$SCRIPT_DIR/samples/verify-$VOICE.wav}"

# One clip: duration, loudness, dynamics, peak, silence gaps, tail level.
analyze() {
  local file="$1"
  local label="${2:-$1}"
  [ -f "$file" ] || { echo "找不到文件: $file" >&2; return 1; }

  local duration lufs tp lra mean max
  duration="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$file" 2>/dev/null || echo 0)"
  local loud
  loud="$(ffmpeg -hide_banner -nostats -i "$file" \
    -af "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json" -f null - 2>&1 || true)"
  lufs="$(printf '%s\n' "$loud" | sed -n 's/.*"input_i" *: *"\(-\{0,1\}[0-9.]*\)".*/\1/p' | head -1)"
  tp="$(printf '%s\n' "$loud" | sed -n 's/.*"input_tp" *: *"\(-\{0,1\}[0-9.]*\)".*/\1/p' | head -1)"
  lra="$(printf '%s\n' "$loud" | sed -n 's/.*"input_lra" *: *"\(-\{0,1\}[0-9.]*\)".*/\1/p' | head -1)"
  local vol
  vol="$(ffmpeg -hide_banner -nostats -i "$file" -af volumedetect -f null - 2>&1 || true)"
  mean="$(printf '%s\n' "$vol" | sed -n 's/.*mean_volume: *\(-\{0,1\}[0-9.]*\) dB.*/\1/p' | head -1)"
  max="$(printf '%s\n' "$vol" | sed -n 's/.*max_volume: *\(-\{0,1\}[0-9.]*\) dB.*/\1/p' | head -1)"

  echo "== $label =="
  echo "时长: ${duration}s   响度: ${lufs:-?} LUFS   真峰值: ${tp:-?} dBTP   LRA: ${lra:-?} LU"
  echo "平均: ${mean:-?} dB   峰值: ${max:-?} dB"

  # Pause distribution: every silence >= 0.15 s at -45 dB.
  local sil
  sil="$(ffmpeg -hide_banner -nostats -i "$file" \
    -af 'silencedetect=noise=-45dB:d=0.15' -f null - 2>&1 || true)"
  local leading trailing longest gaps
  leading="0"; trailing="0"; longest="0"; gaps=""
  local last_start=""
  while IFS= read -r line; do
    case "$line" in
      *silence_start:*)
        last_start="$(printf '%s\n' "$line" | sed -n 's/.*silence_start: *\(-\{0,1\}[0-9.]*\).*/\1/p')"
        ;;
      *silence_end:*)
        local end
        end="$(printf '%s\n' "$line" | sed -n 's/.*silence_end: *\(-\{0,1\}[0-9.]*\).*/\1/p')"
        [ -n "$last_start" ] || continue
        local gap
        gap="$(awk -v a="$last_start" -v b="$end" 'BEGIN{printf "%.3f", b-a}')"
        if [ "$(awk -v a="$last_start" 'BEGIN{print (a<=0.05)?1:0}')" = "1" ]; then
          leading="$gap"
        fi
        gaps="$gaps $gap"
        longest="$(awk -v a="$longest" -v b="$gap" 'BEGIN{print (b>a)?b:a}')"
        # Silence that runs into EOF is the trailing tail.
        if [ "$(awk -v e="$end" -v d="$duration" 'BEGIN{print (e>=d-0.05)?1:0}')" = "1" ]; then
          trailing="$gap"
        fi
        last_start=""
        ;;
    esac
  done <<EOF
$sil
EOF
  if [ -n "$last_start" ]; then
    trailing="$(awk -v a="$last_start" -v d="$duration" 'BEGIN{printf "%.3f", d-a}')"
  fi
  echo "首静音: ${leading}s   尾静音: ${trailing}s   最长句内停顿: ${longest}s"
  echo "停顿分布:${gaps:- 无}"

  # Last 300 ms: a natural decay should be quiet but not a hard cut.
  local tail_rms
  tail_rms="$(ffmpeg -hide_banner -nostats -sseof -0.3 -i "$file" \
    -af 'astats=metadata=0:measure_perchannel=none' -f null - 2>&1 \
    | sed -n 's/.*RMS level dB: *\(-\{0,1\}[0-9.]*\|-inf\).*/\1/p' | head -1)"

  # Effective bandwidth from the average PSD: the highest frequency that still
  # carries real content. 2-pole highpass measurements leak on MP3 material.
  local bw
  bw="$(python3 - "$file" <<'PY'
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
)"
  echo "有效带宽: ${bw} Hz（参考：indexTTS2 上限约 11000；8000 说明参考音是 16 kHz 上采样）"

  echo "-- 检查清单 --"
  check "时长 > 1s" "$(awk -v d="$duration" 'BEGIN{print (d>1)?1:0}')" "$duration"
  check "峰值 < -0.1 dB（无削波）" "$(awk -v m="${max:-0}" 'BEGIN{print (m<-0.1)?1:0}')" "${max:-?} dB"
  check "整体响度 -16±2 LUFS" "$(awk -v l="${lufs:-0}" 'BEGIN{print (l>-18 && l<-14)?1:0}')" "${lufs:-?} LUFS"
  check "真峰值 <= -1 dBTP" "$(awk -v t="${tp:-0}" 'BEGIN{print (t<=-1)?1:0}')" "${tp:-?} dBTP"
  check "结尾静音 >= 0.05s（无硬截断）" "$(awk -v s="$trailing" 'BEGIN{print (s>=0.05)?1:0}')" "${trailing}s"
  check "句内停顿 <= 1.2s（无异常长停顿）" "$(awk -v s="$longest" 'BEGIN{print (s<=1.2)?1:0}')" "${longest}s"
  check "LRA >= 1.5（有基本动态）" "$(awk -v l="${lra:-0}" 'BEGIN{print (l>=1.5)?1:0}')" "${lra:-?} LU"
  check "有效带宽 >= 9.5 kHz（参考音不闷）" "$(awk -v b="${bw:-0}" 'BEGIN{print (b=="?"||b>=9500)?1:0}')" "${bw:-?} Hz"
  echo "尾 300ms RMS: ${tail_rms:-?} dB（越低越接近自然收音，-30 以上要听是否有硬切）"
}

PASS=0
FAIL=0
check() {
  local name="$1" ok="$2" value="$3"
  if [ "$ok" = "1" ]; then
    printf '  ✅ %s (%s)\n' "$name" "$value"; PASS=$((PASS + 1))
  else
    printf '  ❌ %s (%s)\n' "$name" "$value"; FAIL=$((FAIL + 1))
  fi
}

if [ $# -ge 2 ]; then
  analyze "$1" "before: $1"
  echo
  analyze "$2" "after: $2"
  exit 0
fi

if [ $# -eq 1 ]; then
  analyze "$1"
  exit 0
fi

# No clip given: synthesize the fixed test text with the running service.
echo "合成测试文本（$VOICE @ $URL），CPU 推理可能需要数分钟……"
mkdir -p "$(dirname "$OUT")"
payload="$(TEXT="$TEXT" VOICE="$VOICE" python3 - <<'PY'
import json, os
print(json.dumps({
    "text": os.environ["TEXT"],
    "voiceId": os.environ["VOICE"],
    "speed": 0.86,
    "emotion": "warm",
    "styleDegree": 0.55,
}, ensure_ascii=False))
PY
)"
curl -sS --max-time 3600 -X POST "$URL/tts" -H 'Content-Type: application/json' \
  --data "$payload" -o "$OUT"
echo "已保存: $OUT"
echo
analyze "$OUT"
