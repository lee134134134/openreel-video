# lipsync.json（数字人口型工作流）契约

> 用于 `POST /api/videogen/lipsync` 与 `ComfyUIService.generateLipSync()`。
> 本仓库**不内置**可直接运行的 MuseTalk 权重/节点图（模型体积大且节点依赖因安装而异）；需要你按本文契约导出 API 格式工作流。

## 放置位置

- 默认：`apps/server/comfy-workflows/lipsync.json`
- 或设置环境变量：`COMFYUI_LIPSYNC_WORKFLOW=/abs/path/to/lipsync.json`
- 骨架参考：`apps/server/comfy-workflows/lipsync.json.template`（仅占位，不可直接运行）

未配置时接口返回明确错误（不会静默降级）。

## 输入/输出约定

工作流必须是 **ComfyUI API 格式 JSON**（`Save (API Format)` 导出）。

服务端会自动上传参考图/音频到 ComfyUI，并替换以下 token（按你的节点需要任选别名）：

| Token | 含义 |
|---|---|
| `__IMAGE__` / `__SPEAKER_IMAGE__` / `__FIRST_FRAME__` | 说话人参考图（本地文件，已上传到 ComfyUI input） |
| `__AUDIO__` / `__DRIVING_AUDIO__` | 口播音频（wav/mp3，本地文件，已上传到 ComfyUI input） |
| `__PROMPT__` | 可选提示词（默认 `natural talking head, accurate lip sync, stable camera`） |
| `__NEGATIVE__` | 负面提示词（默认空） |
| `__SEED__` | 随机种子 |
| `__FPS__` | 输出帧率（默认 24） |
| `__PREFIX__` | 输出文件名前缀 |

输出：工作流需产出视频/图像序列（ComfyUI history 可取回的文件）。服务端会把结果转为 mp4，并把原始口播音频 mux 回成片（音频为 master）。

## 推荐路线（M6）

- **首选（Apple Silicon M6）**：MuseTalk / MuseTalk-MLX 路线，先做 30 秒口型样片，再做长片。
- **备选**：任意 ComfyUI 口型驱动节点（如 Wav2Lip/MuseTalk/LatentSync 等）的 API 工作流，只要满足上述 token 契约。
- **无口型模型时**：先走 `POST /api/videogen/live`（参考脸 + 分镜 I2V + TTS）产出演示型口播，不强行上数字人。

## 最小验收

```bash
# 1) ComfyUI 已启动且工作流可用
# 2) 先准备一张正面人像和一段 10~30 秒 wav

curl -sS -X POST http://127.0.0.1:4000/api/videogen/lipsync \
  -H 'Content-Type: application/json' \
  -d '{"image":"uploads/face.png","audio":"uploads/narration.wav","fps":25,"outputName":"lipsync-smoke"}' | jq

# 3) 检查返回的 videoUrl 可播放，且口型/音频同步
```

验收要点：嘴型同步、牙齿/嘴边无明显畸形、脸部身份稳定、无明显抖动；连续多段后无内存泄漏/崩溃（见 M6 第 14 节）。
