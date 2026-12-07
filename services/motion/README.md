# 2.5D Parallax Motion Service (OpenReel)

本地 Python 辅助服务：把一张静帧做成立体视差运镜视频（前景/背景差速运动），
无 ComfyUI 时也能产出动态镜头。由 `apps/server/src/videogen/parallax-motion.service.ts`
调用，不监听端口。

## 安装

```bash
bash services/motion/setup.sh
```

脚本会创建 `.venv`，安装 `numpy` / `opencv-python-headless` / `onnxruntime`，
并下载 MiDaS small ONNX 深度模型（可选，失败时使用伪深度回退）。
模型目录与 venv 已被 `.gitignore` 忽略，不会提交。

## 手动运行

```bash
services/motion/.venv/bin/python services/motion/parallax.py \
  --input still.png --output clip.mp4 \
  --width 1280 --height 720 --fps 24 --duration 5 --motion push_in
```

支持的运动：`push_in` / `pull_out` / `pan_left` / `pan_right` / `pan_up` / `pan_down` / `orbit` / `float`。

## 服务端配置（可选）

服务端会自动探测 `services/motion/.venv/bin/python` 与 `services/motion/models/*.onnx`；
需要覆盖时在 `apps/server/.env` 中设置：

```ini
# PYTHON_BIN=/absolute/path/to/python3
# PARALLAX_SCRIPT=/absolute/path/to/services/motion/parallax.py
# DEPTH_MODEL_PATH=/absolute/path/to/services/motion/models/depth_anything_v2_small.onnx
```

没有深度模型时会退化为伪深度，仍能输出运镜视频，只是层次感较弱。
