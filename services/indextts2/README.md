# indexTTS2 Local Service (OpenReel)

本地 HTTP TTS 服务，适配 `apps/server/src/tts/indextts2.adapter.ts`。
视频配音（videogen 旁白）和文字转语音面板共用这一个服务。

## 接口
- `GET /health` → `{ ok, engine, fallback, clone, device }`
- `POST /tts` `{ "text": "...", "voiceId?": "...", "speed?": 1.0, "emotion?": "...", "styleDegree?": 1.0, "promptWav?": "...", "style?": "..." }` → `audio/wav`

## 快速启动（Intel Mac：Docker）

官方 indexTTS2 依赖 `torch==2.8`，PyTorch 2.8 没有 macOS x86_64 的 wheel，
所以 Intel Mac 上通过 Docker（linux/amd64）运行：

```bash
cd services/indextts2

# 1) 首次：下载官方模型（IndexTTS-2.5，约数 GB）
.venv/bin/huggingface-cli download IndexTeam/IndexTTS-2.5 --local-dir checkpoints

# 2) 构建并启动（监听 127.0.0.1:8787）
docker compose up -d --build

# 3) 确认
curl -s http://127.0.0.1:8787/health
```

Apple Silicon / Linux / Windows 也可以直接按官方仓库 <https://github.com/index-tts/index-tts>
用 `uv sync --all-extras` 安装，然后把 `INDEXTTS2_URL` 指向它。

## 引擎
- **indexTTS2**（唯一正式引擎）：支持 IndexTTS-2.5（`indextts.infer_v2_5`）
  与 IndexTTS-2（`indextts.infer_v2`），零样本音色克隆。
- macOS `say`：仅作为没有模型时的应急回退（Docker 内不可用）。

## 本机实测（Intel i5-1038NG7，8 线程，Docker 8GB 内存）
- 首次请求：约 4 分钟（含模型加载）
- 之后短句：约 1 分钟/句；长旁白按句分段，耗时随字数线性增长
- 内存峰值：约 5.5GB（Docker Desktop 默认 8GB 够用；长文本会自动分段）
- 辅助模型（w2v-bert、MaskGCT 语义编解码、CAMPPlus、BigVGAN，约 2.9GB）
  首次加载时自动下载到 `checkpoints/hf_cache/`，之后离线可用

查看日志：`docker compose logs -f`

## 人声克隆
indexTTS2 是零样本克隆：把 3–10 秒干净人声放到 `samples/reference.wav` 即可
（也可设置 `INDEXTTS2_REF_AUDIO`，或在请求里传 `promptWav`）。
仓库预置了一段示例样本，直接可用；换成自己的声音即可。

## 环境变量（apps/server/.env）
| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `INDEXTTS2_URL` | `http://127.0.0.1:8787` | 服务地址（适配器读取） |
| `INDEXTTS2_ENGINE` | `auto` | `auto` / `index` / `say` |
| `INDEXTTS2_CFG_PATH` | `checkpoints/config.yaml` | indexTTS2 配置 |
| `INDEXTTS2_MODEL_DIR` | `checkpoints` | indexTTS2 权重目录 |
| `INDEXTTS2_DEVICE` | `auto` | `cpu` / `mps` / `cuda:0` |
| `INDEXTTS2_FP16` | `0` | GPU 半精度（IndexTTS-2） |
| `INDEXTTS2_BF16` | `0` | bfloat16（IndexTTS-2.5） |
| `INDEXTTS2_USE_CUDA_KERNEL` | `0` | BigVGAN CUDA kernel |
| `INDEXTTS2_LANG` | `ZH` | IndexTTS-2.5 语言（ZH/EN/JA/ES/AR） |
| `INDEXTTS2_REF_AUDIO` | `samples/reference.wav` | 克隆参考音频 |
| `INDEXTTS2_VOICES` | `default` | 音色列表（逗号分隔） |
| `INDEXTTS2_TIMEOUT_MS` | `7200000` | 服务端等待配音的超时（毫秒） |
| `INDEXTTS2_CHUNK_CHARS` | `800` | 长文分段的每段字符数 |
| `INDEXTTS2_CONCURRENCY` | `1` | 并发合成数（服务单锁时保持 1） |
| `INDEXTTS2_RETRY` | `4` | 服务繁忙（429）时的重试次数 |
| `INDEXTTS2_CACHE` | `1` | 复用相同片段合成结果 |
| `INDEXTTS2_CACHE_MAX` | `400` | 片段缓存条数上限（按最旧淘汰） |
| `INDEXTTS2_CACHE_MAX_MB` | `1024` | 片段缓存总大小上限（MB） |
| `INDEXTTS2_DEAI` | `1` | 后期 EQ/压缩/响度统一 |
| `INDEXTTS2_SAY_RATE` | `200` | say 回退语速 |
| `INDEXTTS2_SAY_PBAS` | `4` | say 音高基线 |
| `INDEXTTS2_TAIL_RISE` | `10` | say 句尾上扬 |
| `INDEXTTS2_BREATH_MS` | `90` | say 换气停顿 |

同一时间只跑一段合成：并发请求会立即收到 429「配音服务正忙」，避免多个请求互相抢 CPU。

## 去 AI 味（三层）
1. 文本：`naturalize_text()` 去 Markdown/URL/舞台提示，统一标点与省略号。
2. 韵律：模型自身的韵律 + 参考音色。
3. 后期：`master_wav()` 轻 EQ、压齿音、压缩、EBU R128 响度统一与首尾微淡入淡出。
关闭后期：`INDEXTTS2_DEAI=0`。

## OpenReel 配置
```bash
# apps/server/.env
INDEXTTS2_URL=http://127.0.0.1:8787
# INDEXTTS2_VOICES=default
# INDEXTTS2_REF_AUDIO=services/indextts2/samples/reference.wav
```
启动后，`/api/tts/adapters` 会出现 `indextts2`（服务 ready 或 URL 配置时）。
