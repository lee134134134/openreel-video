# Whisper 本地字幕模型（Whisper ONNX）

浏览器端自动字幕（`apps/web/src/workers/whisper-worker.ts`）优先从本机静态目录加载
Whisper ONNX 模型，断外网也能转写；缺失时才回退到远端模型源（可通过
`VITE_WHISPER_MODEL_HOST` 指向本地/镜像服务）。

## 目录与模型版本

下载目录（被 `.gitignore` 忽略，不提交仓库）：

```
services/whisper/models/
  onnx-community/whisper-tiny/
    config.json generation_config.json preprocessor_config.json
    tokenizer.json tokenizer_config.json vocab.json added_tokens.json
    merges.txt normalizer.json special_tokens_map.json quantize_config.json
    onnx/encoder_model_q4.onnx          (~8.2 MB)
    onnx/decoder_model_merged_q4.onnx   (~82.7 MB)
  onnx-community/whisper-large-v3-turbo_timestamped/
    ... 同上
    onnx/encoder_model_q4.onnx          (~405 MB)
    onnx/decoder_model_merged_q4.onnx   (~319 MB)
```

- 模型仓库：`onnx-community/whisper-tiny`、`onnx-community/whisper-large-v3-turbo_timestamped`
- 量化：q4（`dtype: "q4"`，与 worker 配置一致）
- 缓存：模型文件保存本地目录；加载后浏览器 Cache API 也会缓存（大模型可能因配额
  写入失败而仅使用已下载的本地文件，不影响功能）
- 页面内模型选择：`精准 · Large V3 Turbo`（默认）与 `快速 · Whisper Tiny`

## 下载 / 更新（白名单脚本）

```bash
node skills/video-pipeline/scripts/bootstrap.mjs \
  --only=whisper-fast,whisper-accurate --yes
```

`bootstrap.mjs` 从 `hf-mirror.com` 下载（可用 aria2c 16 连接分段），已存在且非空的
文件会跳过；目标源定义在 `skills/video-pipeline/pipeline.config.json` 的 `components`
（`hf-bundle`，目标 `${REPO_ROOT}/services/whisper/models/...`）。

## 静态服务与配置

- 开发/预览服务：`apps/web/vite.config.ts` 的 `whisperModelsPlugin()` 把
  `/whisper-models/*` 映射到 `services/whisper/models/`（可用 `WHISPER_MODELS_DIR` 覆盖根目录）。
- Worker 配置（`apps/web/src/workers/whisper-worker.ts`）：
  - `VITE_WHISPER_LOCAL_PATH`：本地模型 URL 前缀，默认 `/whisper-models/`
  - `VITE_WHISPER_MODEL_HOST`：远端模型源，默认 `https://media.openreel.video/models/`
  - `VITE_WHISPER_ALLOW_REMOTE`：`0` 关闭远端回退，只允许本地（离线强制模式）
- 生产部署：若不经过 Vite 开发服务器，请把 `services/whisper/models` 通过 Nginx/静态服务
  暴露到 `/whisper-models/`，或设置 `VITE_WHISPER_MODEL_HOST` 指向本地模型 HTTP 服务。

## 实测记录（2026-12-24，M6 32GB，本机 Chrome headless）

在 Playwright 中屏蔽 `https://media.openreel.video/**` 请求后，用
`Worker('/src/workers/whisper-worker.ts')` 直接转写本机 `say` 合成的 16kHz WAV：

| 模型 | 语言 | 后端 | 本地模型请求 | 远端请求 | 耗时（含模型加载） | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| fast（whisper-tiny） | en | wasm | 8 个 `/whisper-models/...` | 0（已屏蔽） | 4057 ms | 文本正确，时间戳 `[0, 6]` |
| accurate（large-v3-turbo） | en | webgpu | 8 个 `/whisper-models/...` | 0（已屏蔽） | 8768 ms | 文本正确，时间戳 `[0,3.04]`、`[3.34,5.76]` |
| fast（whisper-tiny） | zh | wasm | 8 个 `/whisper-models/...` | 0（已屏蔽） | 3962 ms | 中文可识别，时间戳 `[0,3.58]`、`[3.58,6.4]` |

证据日志：`/tmp/whisper-e2e-tiny.log`、`/tmp/whisper-e2e-accurate.log`、
`/tmp/whisper-e2e-tiny-zh.log`（本机临时文件，命令见 `docs/local-stack.md`）。
