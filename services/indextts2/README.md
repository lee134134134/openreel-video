# indexTTS2 Local Service (OpenReel)

本地 HTTP TTS 服务，适配 `apps/server/src/tts/indextts2.adapter.ts`。
视频配音（videogen 旁白）和文字转语音面板共用这一个服务。

## 接口
- `GET /health` → `{ ok, engine, fallback, clone, device, voices }`；真实 indexTTS2 引擎就绪时 `fallback` 为空字符串，`voices` 列出 `services/indextts2/voices/` 下发现的音色 id。
- `POST /tts` `{ "text": "...", "voiceId?": "...", "speed?": 1.0, "emotion?": "...", "styleDegree?": 1.0, "promptWav?": "...", "style?": "..." }` → `audio/wav`
- 声纹目录约定见 `services/indextts2/voices/README.md`（`<voiceId>.wav`，容器挂载 `/voices:ro`，`INDEXTTS2_VOICES_DIR=/voices`）。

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

## 语速
服务端适配器默认用 `speed=0.86`（比模型默认的音频长约 16%），适合中文旁白。
可用 `INDEXTTS2_SPEED` 覆盖：`0.8` 更慢，`1.0` 为模型原始语速，`1.1` 更快。
IndexTTS-2.5 会把语速换算成 `duration_factor`（越慢生成越长、耗时也越高）；
参考音频的音色只在首次编码，之后会复用缓存。

## 情感
默认是 `warm`（温暖、带一点日常对话感）。可用 `INDEXTTS2_EMOTION` 选择：
`warm` / `happy` / `gentle` / `serious` / `sad` / `excited` / `calm` / `neutral` / `flat`。
`INDEXTTS2_EMO_GAIN`（默认 `1.35`）放大或收敛情感强度；觉得过头就调到 `1.0`，
想要更平就设 `INDEXTTS2_EMOTION=flat`。

实现上使用模型自带的 8 维情感向量（`emo_vector` + `emo_alpha`），不会额外加载
QwenEmotion 模型，所以不增加内存和首次加载时间。

## 韵律细节（可选）
- `INTERVAL_SILENCE_MS`：模型内部分段之间的静音，默认 `200` 毫秒。
- `SEGMENT_TOKENS`：单个内部分段的最大文本 token，默认 `120`。调大能减少
  长句被模型切开、插入停顿的次数；调小更稳但更碎。
- 采样参数：`TEMPERATURE` / `TOP_P` / `TOP_K` / `REPETITION_PENALTY` /
  `NUM_BEAMS` / `LENGTH_PENALTY`（不设即用模型默认）。
- 母带后处理：`DEAI=0` 可整体关闭，`TAIL_FADE_MS` / `TAIL_PAD_MS` 控制句尾淡出。

## 本机实测（Intel i5-1038NG7，8 线程，Docker 8GB 内存）
- 这台机器只能走 CPU：Intel Iris Plus 没有 CUDA，也没有可用的 MPS 加速。
- 首次请求：约 4 分钟（含模型加载）
- 之后短句：约 1 分钟/句；长旁白按句分段，耗时随字数线性增长
- 内存峰值：约 5.5GB（Docker Desktop 默认 8GB 够用；长文本会自动分段）
- 辅助模型（w2v-bert、MaskGCT 语义编解码、CAMPPlus、BigVGAN，约 2.9GB）
  首次加载时自动下载到 `checkpoints/hf_cache/`，之后离线可用
- 语速 0.86 比 1.0 的音频长约 16%，声码器/扩散部分耗时也相应增加；
  GPT 自回归部分基本不变。追求速度时优先用缓存和较短分段，而不是把语速调快。

查看日志：`docker compose logs -f`

## 质量验证
`verify-voice.sh` 合成固定测试文本（或分析已有音频），输出时长、响度、真峰值、
LRA、首尾静音、句内停顿分布与检查清单：

```bash
cd services/indextts2
./verify-voice.sh                      # 用运行中的服务合成并分析
./verify-voice.sh clip.wav             # 只分析
./verify-voice.sh before.wav after.wav  # 优化前后对比
```

## 人声克隆（用自己的声音）
indexTTS2 是零样本克隆：给 3–10 秒干净人声即可，不需要训练。

### 网页录制
`record_voice_server.py` 提供一个零依赖的本地录音页（麦克风 → 浏览器 → 保存到
`samples/recordings/`）：

```bash
cd services/indextts2
python3 record_voice_server.py --port 8790
# 浏览器打开 http://127.0.0.1:8790/
```

页面会做 3 秒倒计时，录 6–10 秒后自动上传。之后用
`./prepare-voice.sh "$(cat samples/recordings/latest.txt)"` 生成参考音。

### 最快路径（替换默认参考音）
1. 在安静房间录 6–10 秒，正常音量、自然语气，只保留一个人说话。
2. 生成标准参考音（自动去首尾静音、去低频噪声、统一响度、截到 10 秒）：
   ```bash
   cd services/indextts2
   ./prepare-voice.sh ~/Desktop/my-voice.m4a
   ```
   默认写到 `samples/reference.wav`，旧文件会备份为 `reference.wav.bak`。
3. 重启配音服务（必须，见下）：
   ```bash
   docker compose restart indextts2
   ```
4. 在 OpenReel 里生成一句试听；服务 `/health` 的 `clone` 应为 `true`。

### 为什么必须重启
模型按“参考音频路径”缓存说话人/情绪特征。用同一个 `reference.wav` 路径
换内容时，不重启会继续用旧音色。重启容器即可清空缓存。

### 使用其它文件或多个音色
- `INDEXTTS2_PROMPT_WAV`（或 `INDEXTTS2_REF_AUDIO`）指向某个 wav：
  适合固定自己的声音，改 `apps/server/.env` 后重启 server。
- `INDEXTTS2_VOICE_MAP` 把音色名映射到各自的参考 wav（`名字=路径`，逗号分隔），
  适合同时保留多个音色；路径必须是 TTS 服务可见的路径（Docker 里 `samples/`
  挂载为 `/samples`，所以写 `/samples/voices/女声1.wav`）。
- `INDEXTTS2_EMOTION_PROMPT_WAV`（或请求体 `emotionPromptWav`）单独提供情感/韵律
  参考音：音色仍来自音色参考，基频起伏与节奏倾向情感参考。
- 请求体里的 `promptWav` 优先级最高：适合每个项目/每个音色传不同文件。
- `INDEXTTS2_VOICES` 是音色显示名列表；不配 `INDEXTTS2_VOICE_MAP` 时所有名字共用
  同一个参考音。

### 录音质量比时长更重要
- 单人、无背景音乐、无混响、无键盘/风扇声。
- 采样率不是关键，**有效带宽**才是：16 kHz 录音（8 kHz 以上全空）克隆出来会明显发闷，
  即使脚本统一成 24 kHz 也补不回丢失的高频。优先用 24 kHz 以上、真正的宽带录音；
  `prepare-voice.sh` 会输出有效带宽并在不足 9 kHz 时警告。
- 不要大声喊或刻意播音；用你希望成片使用的语气。
- 3 秒以下信息不足，10 秒以上不会更好，反而更容易带入杂音。

## 环境变量（apps/server/.env）
| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `INDEXTTS2_URL` | `http://127.0.0.1:8787` | 服务地址（适配器读取；可逗号分隔多台，按顺序优先） |
| `INDEXTTS2_ENGINE` | `auto` | `auto` / `index` / `say` |
| `INDEXTTS2_CFG_PATH` | `checkpoints/config.yaml` | indexTTS2 配置 |
| `INDEXTTS2_MODEL_DIR` | `checkpoints` | indexTTS2 权重目录 |
| `INDEXTTS2_DEVICE` | `auto` | `cpu` / `mps` / `cuda:0` |
| `INDEXTTS2_FP16` | `0` | GPU 半精度（IndexTTS-2） |
| `INDEXTTS2_BF16` | `0` | bfloat16（IndexTTS-2.5） |
| `INDEXTTS2_USE_CUDA_KERNEL` | `0` | BigVGAN CUDA kernel |
| `INDEXTTS2_LANG` | `ZH` | IndexTTS-2.5 语言（ZH/EN/JA/ES/AR） |
| `INDEXTTS2_EMOTION` | `warm` | 情感风格（warm/happy/gentle/serious/sad/excited/calm/neutral/flat） |
| `INDEXTTS2_EMO_GAIN` | `1.35` | 情感强度增益；1.0 为原始强度，过大可能夸张 |
| `INDEXTTS2_EMO_ALPHA` | 空 | 直接指定情感注入权重 0–1（覆盖 styleDegree×EMO_GAIN） |
| `INDEXTTS2_EMO_SPARSITY` | `0` | 情感向量只保留最强 N 维（0=关闭），避免多维情绪互相冲淡 |
| `INDEXTTS2_TEMPERATURE` | 模型默认 `0.8` | 采样温度；调高韵律更多样，过高会不稳 |
| `INDEXTTS2_TOP_P` | 模型默认 `0.8` | 核采样阈值 |
| `INDEXTTS2_TOP_K` | 模型默认 `30` | Top-K 候选数 |
| `INDEXTTS2_REPETITION_PENALTY` | 模型默认 `10` | 重复惩罚 |
| `INDEXTTS2_NUM_BEAMS` | 模型默认 `3` | beam 数；1 = 纯采样，多样性更高 |
| `INDEXTTS2_EMOTION_PROMPT_WAV` | 空 | 情感/韵律参考音（与音色参考解耦） |
| `INDEXTTS2_REF_AUDIO` | `samples/reference.wav` | 克隆参考音频 |
| `INDEXTTS2_PROMPT_WAV` | 空 | 参考音频别名；请求里的 `promptWav` 优先级最高 |
| `INDEXTTS2_VOICE_MAP` | 空 | 音色名→参考 wav 映射（`名字=路径`，逗号分隔） |
| `INDEXTTS2_VOICE_EMOTIONS` | 空 | 音色名→情感风格（`名字=emotion`，逗号分隔；覆盖全局 `INDEXTTS2_EMOTION`） |
| `INDEXTTS2_SPEED` | `0.86` | 默认语速；0.8 更慢，1.0 原始，>1 更快 |
| `INDEXTTS2_VOICES` | `default` | 音色列表（逗号分隔） |
| `INDEXTTS2_TIMEOUT_MS` | `7200000` | 服务端等待配音的超时（毫秒） |
| `INDEXTTS2_CHUNK_CHARS` | `280` | 长文分段的每段字符数（越小越稳/越不易尾截断，但分段更多） |
| `INDEXTTS2_RETRY` | `4` | 服务繁忙（429）时的重试次数 |
| `INDEXTTS2_TRIM_SILENCE` | `1` | 是否裁剪首尾静音（1=开，0=关） |
| `INDEXTTS2_TRIM_SILENCE_DB` | `-50` | 静音判定阈值（dB）；越接近 0 越激进 |
| `INDEXTTS2_TRIM_SILENCE_KEEP_MS` | `120` | 首部保留的静音/气口（ms） |
| `INDEXTTS2_TRIM_TAIL_KEEP_MS` | `260` | 尾部保留的静音/收音衰减（ms），防止句尾被掐断 |
| `INDEXTTS2_TAIL_FADE_MS` | `60` | Python 侧尾部淡出时长（ms） |
| `INDEXTTS2_TAIL_PAD_MS` | `160` | Python 侧尾部补静音（ms），给自然收音留空间（始终大于淡出） |
| `INDEXTTS2_ENUM_GROUP` | `2` | 长枚举每 N 项插入一个逗号停顿（0=关闭） |
| `INDEXTTS2_JOIN_SILENCE` | `1` | 分段拼接时按标点补停顿（0=关闭） |
| `INDEXTTS2_JOIN_SILENCE_SENTENCE_MS` | `260` | 句末（。！？…）后的额外停顿（ms） |
| `INDEXTTS2_JOIN_SILENCE_SEMICOLON_MS` | `160` | 分号后的额外停顿（ms） |
| `INDEXTTS2_JOIN_SILENCE_COMMA_MS` | `80` | 逗号/顿号后的额外停顿（ms） |
| `INDEXTTS2_JOIN_SILENCE_HARD_MS` | `120` | 无标点硬切处的额外停顿（ms） |
| `INDEXTTS2_JOIN_SILENCE_SCALE` | `1` | 统一缩放所有段间停顿 |
| `INDEXTTS2_CACHE` | `1` | 复用通过质检的分段（PostgreSQL 中的 MP3） |
| `INDEXTTS2_CACHE_MAX` | `400` | 片段缓存条数上限（按最旧淘汰） |
| `INDEXTTS2_CACHE_MAX_MB` | `1024` | 片段缓存总大小上限（MB） |
| `INDEXTTS2_QUALITY_RETRIES` | `2` | 分段质检不通过时的重新合成次数 |
| `INDEXTTS2_MAX_CHARS_PER_SEC` | `25` | 最快可信语速（字/秒）：低于该时长视为截断 |
| `INDEXTTS2_MAX_SEC_PER_CHAR` | `2` | 最慢可信语速上界：超过 `字数×该值+10s` 视为异常 |
| `INDEXTTS2_MIN_MEAN_VOLUME_DB` | `-45` | 平均响度低于该值视为静音/无声 |
| `INDEXTTS2_TRIM_SILENCE` | `1` | 是否裁掉每段首尾静音（`0` 关闭） |
| `INDEXTTS2_TRIM_SILENCE_DB` | `-45` | 静音裁剪阈值（dB，-80..-20）；越高越激进 |
| `INDEXTTS2_TRIM_SILENCE_KEEP_MS` | `100` | 裁剪后保留的留白（毫秒，0..1000） |
| `INDEXTTS2_MAX_EDGE_SILENCE_SEC` | `1.5` | 首尾静音超过该值时给出质检告警 |
| `INDEXTTS2_SILENCE_CHECK_DB` | `-40` | 质检时判定静音的阈值（dB） |
| `INDEXTTS2_SILENCE_CHECK_MIN_MS` | `300` | 质检时最短静音时长（毫秒） |
| `INDEXTTS2_TARGET_LUFS` | `-16` | EBU R128 目标整体响度 |
| `INDEXTTS2_LUFS_TOLERANCE` | `6` | 分段响度允许偏差（LU，超出只告警） |
| `INDEXTTS2_DEAI` | `1` | 后期 EQ/压缩/响度统一 |
| `INDEXTTS2_SAY_RATE` | `200` | say 回退语速 |
| `INDEXTTS2_SAY_PBAS` | `4` | say 音高基线 |
| `INDEXTTS2_TAIL_RISE` | `10` | say 句尾上扬 |
| `INDEXTTS2_BREATH_MS` | `90` | say 换气停顿 |

同一时间只跑一段合成：并发请求会立即收到 429「配音服务正忙」，避免多个请求互相抢 CPU。

## 性能建议（这台机器是 CPU-only）
- 分段严格串行：每段质检通过后才开始下一段，不会并行抢 CPU。
- 分段用 300–500 字（当前 `.env` 为 400）：比 800 更省内存，OOM 重试的代价更小。
- 保持 `INDEXTTS2_CACHE=1`；相同句子/相同参考音色不会重复生成。
- Docker 8GB 够用；若长段仍被 OOM kill，可把 Docker 内存升到 10–12GB（宿主有 32GB）。
- 不要同时跑视频生成、转码等重 CPU 任务；配音时让机器专注。
- `OMP_NUM_THREADS/MKL_NUM_THREADS=4` 是稳妥默认。整机只跑配音时可试 6 并对比耗时，
  但 4 核 8 线程的机器收益有限，不建议超过 6。

## 去 AI 味（三层）
1. 文本：`naturalize_text()` 去 Markdown/URL/舞台提示，统一标点与省略号。
2. 韵律：模型自身的韵律 + 参考音色。
3. 后期：`master_wav()` 轻 EQ、压齿音、压缩、EBU R128 响度统一与首尾微淡入淡出。
关闭后期：`INDEXTTS2_DEAI=0`。

## OpenReel 配置
```bash
# apps/server/.env
INDEXTTS2_URL=http://127.0.0.1:8787
# 两台机器一起配音（按顺序优先，连不上/5xx 自动切换）：
# INDEXTTS2_URL=http://127.0.0.1:8787,http://192.168.1.23:8787
# INDEXTTS2_FALLBACK_URL=http://192.168.1.23:8787
# INDEXTTS2_VOICES=default
# INDEXTTS2_REF_AUDIO=services/indextts2/samples/reference.wav
```

跨机器访问时，另一台机器上要加 `--host 0.0.0.0`
（`python serve.py --host 0.0.0.0 --port 8787`；Docker 镜像已默认 `0.0.0.0`），
并确保防火墙放行 8787。启动后，`/api/tts/adapters` 会出现 `indextts2`（服务 ready 或 URL 配置时）。
