#!/usr/bin/env bash
# Download the ChatTTS weights into models/chattts (mirror-friendly).
set -euo pipefail
cd "$(dirname "$0")"
BASE="${HF_ENDPOINT:-https://hf-mirror.com}/2Noise/ChatTTS/resolve/main"
DEST="models/chattts"
FILES=(
  "config/decoder.yaml" "config/dvae.yaml" "config/gpt.yaml" "config/path.yaml" "config/vocos.yaml"
  "asset/Decoder.safetensors" "asset/DVAE.safetensors" "asset/Embed.safetensors" "asset/Vocos.safetensors"
  "asset/gpt/config.json" "asset/gpt/model.safetensors"
  "asset/tokenizer/special_tokens_map.json" "asset/tokenizer/tokenizer_config.json" "asset/tokenizer/tokenizer.json"
)
for f in "${FILES[@]}"; do
  mkdir -p "$DEST/$(dirname "$f")"
  if [ -s "$DEST/$f" ]; then
    echo "skip $f"
    continue
  fi
  echo "get  $f"
  curl -fL --retry 5 --retry-delay 2 --connect-timeout 20 -o "$DEST/$f" "$BASE/$f"
done
du -sh "$DEST"
