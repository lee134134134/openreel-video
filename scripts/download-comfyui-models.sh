#!/usr/bin/env bash
set -euo pipefail
# Download lightweight models for Intel Mac CPU ComfyUI. Uses hf-mirror.com (reachable in CN).
COMFY="${COMFYUI_DIR:-$HOME/ComfyUI-openreel}"
CKPT="$COMFY/models/checkpoints"
VAE="$COMFY/models/vae"
LORA="$COMFY/models/loras"
ANIM="$COMFY/models/animatediff_models"
mkdir -p "$CKPT" "$VAE" "$LORA" "$ANIM"
dl(){ local url="$1" out="$2"; if [ -f "$out" ]; then echo "[skip] $(basename "$out")"; return; fi; echo "[get] $(basename "$out")"; curl -L --fail --retry 2 -C - -o "$out.part" "$url" && mv "$out.part" "$out"; }

# SD 1.5 photoreal (good CPU baseline for keyframes) - 4.3GB
# dl "https://hf-mirror.com/SG161222/Realistic_Vision_V6.0_B1_noVAE/resolve/main/Realistic_Vision_V6.0_NV_B1_fp16.safetensors" "$CKPT/Realistic_Vision_V6.0_NV_B1_fp16.safetensors"
# VAE
# dl "https://hf-mirror.com/stabilityai/sd-vae-ft-mse-original/resolve/main/vae-ft-mse-840000-ema-pruned.safetensors" "$VAE/vae-ft-mse-840000-ema-pruned.safetensors"
# AnimateDiff Lightning (fast 4-step motion module) - 1.8GB
# dl "https://hf-mirror.com/ByteDance/AnimateDiff-Lightning/resolve/main/animatediff_lightning_4step_diffusers.safetensors" "$ANIM/animatediff_lightning_4step_diffusers.safetensors"

echo "Uncomment the models you want in scripts/download-comfyui-models.sh and re-run."
echo "Recommended for Intel Mac (CPU, slow but works):"
echo " - Realistic Vision V6 (SD1.5) fp16 ~2GB (keyframes)"
echo " - sd-vae-ft-mse-840000-ema-pruned"
echo " - AnimateDiff-Lightning 4step (short motion, experimental on CPU)"
