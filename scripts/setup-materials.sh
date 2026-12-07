#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${OPENREEL_DATA_DIR:-$HOME/.openreel/server}"
MAT_DIR="$DATA_DIR/materials"
mkdir -p "$MAT_DIR/video" "$MAT_DIR/image" "$MAT_DIR/audio" "$MAT_DIR/bgm"
MANIFEST="$MAT_DIR/manifest.json"
[ -f "$MANIFEST" ] || echo '{}' > "$MANIFEST"

download() {
  local url="$1" out="$2" name="$3" kind="$4" source="$5"
  if [ -f "$out" ]; then echo "  [skip] $name"; return 0; fi
  echo "  [get]  $name"
  curl -L --fail --retry 2 --connect-timeout 15 -o "$out.part" "$url" && mv "$out.part" "$out" || { rm -f "$out.part"; echo "  [warn] download failed: $url"; return 0; }
  # register in manifest (best-effort python)
  python3 - "$MANIFEST" "$kind/$(basename "$out")" "$name" "$source" <<'PY'
import json,sys
p,rel,name,source=sys.argv[1:5]
try: m=json.load(open(p))
except: m={}
m.setdefault(rel,{}).update({"name":name,"source":source,"tags":["starter","cc0"]})
open(p,'w').write(json.dumps(m,ensure_ascii=False,indent=2))
print('  [ok]  ', rel)
PY
}

echo "== OpenReel 素材库 =="
echo "目录: $MAT_DIR"

# Starter CC0/public-domain samples (small). Safe to re-run.
download "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4" \
  "$MAT_DIR/video/cc0-flower.mp4" "Flower (CC0)" "video" "mdn-cc0"

# Pexels free videos require no key for direct file download when URL is known; these are
# common free samples. If blocked, user can drop their own files into $MAT_DIR/video.
download "https://www.pexels.com/video/3571264/download/" \
  "$MAT_DIR/video/pexels-ocean-3571264.mp4" "Ocean waves (Pexels free)" "video" "pexels-free" || true
download "https://www.pexels.com/video/856973/download/" \
  "$MAT_DIR/video/pexels-city-night-856973.mp4" "City night (Pexels free)" "video" "pexels-free" || true
download "https://www.pexels.com/video/3129671/download/" \
  "$MAT_DIR/video/pexels-clouds-3129671.mp4" "Clouds timelapse (Pexels free)" "video" "pexels-free" || true

# A small royalty-free BGM sample (Pixabay CDN style links may change; best-effort).
# Users should place own BGM into $MAT_DIR/bgm or $MAT_DIR/audio.

# Create a local README
cat > "$MAT_DIR/README.md" <<'MD'
# OpenReel 本地素材库

把素材文件直接放进对应目录，然后在 AI Studio / API 里即可看到：

- `video/`  视频素材（mp4/mov/webm/mkv）——可作为 B-roll/背景片段
- `image/`  图片素材（png/jpg/webp）
- `audio/`  音频素材（mp3/wav/m4a）
- `bgm/`    背景音乐

API:
- `GET /api/materials?kind=video` 列表
- `POST /api/materials/scan` 重新扫描目录
- `POST /api/materials/import` { "path": "/abs/path.mp4", "kind":"video", "name":"my clip" }

也可以手动把文件复制到本目录，服务会按文件系统列出。
MD

echo ""
echo "素材数量："
find "$MAT_DIR/video" "$MAT_DIR/image" "$MAT_DIR/audio" "$MAT_DIR/bgm" -type f 2>/dev/null | wc -l | tr -d ' '
echo "完成。可在编辑器/接口中通过 /api/materials 查看。"
