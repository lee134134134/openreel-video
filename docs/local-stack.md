# 本地完整栈：编辑器 + AI 服务端 + 配音

本仓库在 OpenReel 编辑器之上加了一整套本地 AI 生产能力（AI Studio 对话、分镜成片、配音、
发布）。这份文档讲清楚**怎样把这一整套在本机跑起来**、每个能力依赖什么配置、以及出问题时
先看哪里。接口契约见 [server-api.md](./server-api.md)，配音服务的细节见 `services/indextts2/README.md`，2.5D 运镜见 `services/motion/README.md`。

## 组成与端口

| 进程 | 位置 | 默认地址 | 作用 |
|---|---|---|---|
| Web 编辑器 | `apps/web`（Vite） | http://localhost:5173（`start.sh` 用 5174） | 时间线编辑器 + 右侧 AI Studio 面板 |
| API 服务端 | `apps/server`（NestJS） | http://localhost:4000/api | LLM 对话/工具、分镜与成片、TTS 调度、FFmpeg 渲染队列、发布连接器、插件运行时、PostgreSQL |
| indexTTS2 本地配音 | `services/indextts2`（Python/FastAPI + Docker） | http://127.0.0.1:8787 | 唯一配音适配器，支持情绪指令、去 AI 味与参考音频克隆（可选） |
| ComfyUI | 外部目录 `COMFYUI_DIR`（M6 默认 `/Volumes/HD/ComfyUI`） | http://127.0.0.1:8188 | 分镜首帧/角色参考图、LTX i2v/flf2v 兜底（MPS 参数启动） |
| FastMetal 引擎 | `FASTMETAL_HOME`（M6 默认 `/Volumes/HD/FastMetal`） | http://127.0.0.1:8766 | Apple Silicon 主视频引擎：生成 480p 审片源（T2V，`--fast` 离线缓存） |
| 2.5D 运镜（视差） | `services/motion`（Python/OpenCV） | 无端口 | 静态图生成立体视差运镜，无 ComfyUI 时也能出动态镜头（可选） |
| Whisper 字幕模型 | `services/whisper/models/`（本地静态服务 `/whisper-models/`） | — | 浏览器端自动字幕 ONNX 模型（离线可用，`bootstrap.mjs --only=whisper-fast,whisper-accurate --yes`） |
| MediaPipe 分割模型 | `services/mediapipe/models/`（本地静态服务 `/mediapipe-models/`） | — | 人物抠像主体遮罩模型（`selfie_multiclass_256x256.tflite` 16.4MB + `selfie_segmenter.tflite` 250KB，见 `services/mediapipe/README.md`） |
| FFmpeg / ffprobe | `FFMPEG_PATH`（M6 用 `brew install ffmpeg-full` 后指向 `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`） | — | 合成、转码、字幕（drawtext/ass）、探时长（**必需**） |

数据库是 PostgreSQL：默认由 docker compose 的 `postgres` 服务提供（数据卷 `openreel_pgdata`），
连接串用 `DATABASE_URL` 配置（默认 `postgres://openreel:openreel@127.0.0.1:5432/openreel`）。
媒体文件落在 `~/.openreel/server`：`uploads/`（上传与单独合成的音频）、`jobs/`（成片与渲染产物）。
成片通过 `/api/files/jobs/<id>.mp4` 提供给编辑器。

## 依赖

- Node.js ≥ 22.13 + PostgreSQL（compose 的 `postgres` 服务或自备实例，`DATABASE_URL` 指向它；
  仓库声明 `packageManager: pnpm@11.7.0`，版本不匹配时 pnpm 会报
  `ERR_PNPM_PNPM_ENGINE_IDENTITY_UNVERIFIABLE`，用 `corepack enable && corepack prepare pnpm@11.7.0 --activate` 对齐）
- FFmpeg（含 `ffprobe`）。想要字幕烧录效果，构建需带 libfreetype（drawtext）或 libass；
  macOS 可 `brew install ffmpeg-full` 并设置 `FFMPEG_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`；
  两者都没有时渲染仍会成功，但会在 render job `warnings` 中显式提示跳过字幕（不再静默）。
- 可选：Docker（indexTTS2；Intel Mac 必需，Linux/Apple Silicon 也可直接装）与 Python 3.10+（2.5D 运镜）；indexTTS2 首次运行会下载模型，需数 GB 磁盘。

## 快速开始

```bash
# 1) 安装依赖并准备 WASM
pnpm install
pnpm build:wasm

# 2) 服务端配置（至少填一个 LLM Key；不填则分镜走离线兜底方案）
cp apps/server/.env.example apps/server/.env
$EDITOR apps/server/.env

# 3) 一键启动（M6：PostgreSQL → indexTTS2 → ComfyUI → FastMetal → API → Web）
./start.sh              # 启动全部；./start.sh --check-only 只探活；./status.sh / ./stop.sh
```

打开 http://127.0.0.1:5173，右上角进入 **AI Studio**。M6 环境诊断：
`node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict`（全部通过才退出 0）。面板顶部的圆点变绿表示已连上
`http://localhost:4000`；点齿轮可改服务器地址（保存在浏览器 localStorage）。

## 手动启动（推荐用于排查）

三个进程分别启动，日志互不干扰：

```bash
# 终端 1：API 服务端（dotenv 读取 apps/server/.env，必须在该目录下运行）
pnpm --filter @openreel/server dev

# 终端 2：Web 编辑器
pnpm dev            # 或 pnpm --filter @openreel/web dev --port 5173

# 终端 3（可选）：indexTTS2（Docker，Intel Mac 也能跑）
cd services/indextts2 && docker compose up -d --build
```

注意：`apps/server/.env` 只在工作目录为 `apps/server` 时被 `dotenv` 读取。用
`node apps/server/dist/main.js` 从仓库根启动时，环境变量需要由 shell 提供。

## Docker 部署与 CI/CD

整套栈也可以用 Docker 一次拉起（web + server + indexTTS2，ComfyUI 可选）：

```bash
cp .env.docker.example .env      # 填 OPENCODE_API_KEY
./start-docker-intel.sh         # Intel Mac；其它平台用 docker compose up -d --build
```

- **CI**（`.github/workflows/ci.yml`）：除 typecheck/lint/test 外，还会 `docker compose config`
  校验编排文件，并实际构建 `web`、`server` 两个镜像。
- **镜像发布**（`.github/workflows/docker.yml`）：推送 `v*` tag 时把
  `openreel-{web,server,indextts2}` 推到 GHCR；也可手动触发（不勾选 push 时只构建不推送）。
- **用已发布镜像部署**：`docker-compose.prod.yml` 覆盖为镜像模式

```bash
export OPENREEL_IMAGE_PREFIX=ghcr.io/<owner>
export OPENREEL_IMAGE_TAG=latest
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --no-build
```

`indextts2` 镜像不依赖本地 `index-tts` 源码：有本地副本时直接使用，干净检出时按
`INDEXTTS2_REF`（默认固定 commit）从官方仓库拉取。

## 服务端最小配置

`apps/server/.env` 里真正决定"能不能用"的只有几组：

```ini
# 跨域：必须包含编辑器实际地址（默认只放行 5173）
OPENREEL_CORS=http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174

# LLM（分镜脚本、AI 改片、场景插画）
OPENCODE_BASE_URL=https://opencode.ai/inference/go/openai/v1
OPENCODE_API_KEY=...
OPENCODE_MODEL=deepseek-v4.1-flash

# FFmpeg
FFMPEG_PATH=ffmpeg
```

其余配置按需打开，完整清单以 `.env.example` 为准：

| 能力 | 变量 | 不配置时的行为 |
|---|---|---|
| 限额自动切换 | `OPENCODE_FALLBACK_API_KEY` 等 | 主账户 401/402/429 时直接报错 |
| 本地画面生成（推荐） | `COMFYUI_BASE_URL`（或 `VIDEOGEN_PROVIDER=comfyui`） | 未启用时回退云端图像服务；都没有则任务失败并提示配置 |
| 云端图像生成 | `IMAGE_BASE_URL` / `IMAGE_API_KEY` / `IMAGE_MODEL` | `LOCAL_ONLY=1` 时禁用；未配置时不会退回幻灯片 |
| 成片分辨率 | `VIDEOGEN_RESOLUTION=480\|1080\|2160` | 缺省 480p 审片档；`720` 会被降级为 480（720p 只能由审核通过的 `/upscale` 产出）|
| 审片门禁 | `POST /api/videogen/jobs/:id/review` → `POST .../upscale` | 默认 pending；未审核/驳回调用 upscale 返回 409；审核通过且 `eval.passed` 才允许 720p |
| 纯本地模式 | `LOCAL_ONLY=1` / `VIDEOGEN_LOCAL_ONLY=1` | 默认关闭；开启后禁止所有云端画面/视频/BGM 出网（LLM 仍见下方外部依赖表）|
| 本地配音 | `INDEXTTS2_URL`（默认 `http://127.0.0.1:8787`） | 服务不可用时回退到 `mock` 提示音；健康示例 `engine=indextts-2.5, device=cpu, fallback=""` |
| 音色资产 | `services/indextts2/voices/<voiceId>.wav` / `INDEXTTS2_VOICE_MAP` | 见 `services/indextts2/voices/README.md` |
| 口型驱动 | `COMFYUI_LIPSYNC_WORKFLOW`（真实 MuseTalk 等工作流） | 当前默认 `lipsync.json` 是占位模板：`/api/videogen/lipsync` 返回 409，前端标注“口型驱动未配置”|
| 发布 | 插件中心填凭据，或 `OPENREEL_PLUGIN_<ID>_<KEY>` | 连接器 API/卡片显示“已连接/未连接/已过期”，凭据缺失不会当作发布成功 |

## 配音（TTS）如何选择

项目统一使用本地 **indexTTS2**，`mock` 仅作为离线兜底：

| 适配器 | 启用条件 | 说明 |
|---|---|---|
| `indextts2` | `services/indextts2` 在 `INDEXTTS2_URL`（默认 8787，可逗号分隔多台）可访问 | 本地、免费，支持情绪指令与参考音频克隆 |
| `mock` | 始终注册 | 合成提示音，用于纯离线冒烟 |

要点：

- 先启动 indexTTS2，再启动/重启 API 服务端。`curl http://127.0.0.1:8787/health` 可确认服务在线。
- 长文配音是后台任务：状态落在 PostgreSQL，服务重启或睡眠唤醒后会从已完成分段继续，
  网络/休眠类错误默认自动续跑 3 次（`INDEXTTS2_MAX_AUTO_RESUME` 可调）。
- 可选配置：`INDEXTTS2_VOICE_MAP`（`音色=/voices/音色.wav`，声纹文件放
  `services/indextts2/voices/<voiceId>.wav`，容器挂载 `/voices:ro`；详见
  `services/indextts2/voices/README.md`）、`INDEXTTS2_PROMPT_WAV`（参考音频）、
  `INDEXTTS2_SPEED`（默认 0.86，数值越小越慢）、`INDEXTTS2_EMOTION`（默认 warm）、
  `INDEXTTS2_EMO_GAIN`（情感强度，默认 1.35）。
- 文字转语音面板（`TextToSpeechPanel`）：支持「口播模式」仅音频 / 音频+BGM / 数字人口播（`/api/videogen/live`）、情绪预设、声纹配置状态提示、文本完整性实时告警（`POST /api/tts/integrity`）、草稿版本历史（`/api/tts/script/draft/versions`）以及默认“生成后自动入配音轨并生成时间戳字幕”（后端返回按句对齐的 `cues`）；后台任务卡展示缓存命中段数/失败段原因并支持“从失败分段重试”。
- 健康检查语义：`fallback` 为空表示真实 indexTTS2 引擎就绪；若出现 `macos-say` 说明模型未加载，
  doctor `--strict` 会判未就绪。M6 上 `device=cpu`，实测 RTF≈7.5（30s 旁白约 3–4 分钟），
  长文任务请预留时间或使用分段续跑。
- 显式传 `adapterId` 可指定适配器（见 `POST /api/tts/synthesize`）。
- `GET /api/tts/adapters` 列出的是**已注册**的适配器，不代表服务已就绪。

### 两台机器一起配音

`INDEXTTS2_URL` 支持逗号分隔的主机列表（按顺序优先），也可以把附加机器写在
`INDEXTTS2_FALLBACK_URL`：

```bash
INDEXTTS2_URL=http://127.0.0.1:8787,http://192.168.1.23:8787
# 等价写法：
# INDEXTTS2_URL=http://127.0.0.1:8787
# INDEXTTS2_FALLBACK_URL=http://192.168.1.23:8787
```

- 某台机器拒绝连接、建连超时或返回 5xx 时，当前分段自动改由下一台合成；
  429（正在生成上一段）会先尝试另一台，再退避重试。
- 建连超时由 `INDEXTTS2_CONNECT_TIMEOUT_MS`（默认 8000 毫秒）控制，只限制 TCP 握手；
  合成本身仍由 `INDEXTTS2_TIMEOUT_MS`（默认 2 小时）保护，所以一台机器睡眠时
  不会把整段配音卡住。
- 分段缓存按“文本 + 音色 + 情感参数”的内容哈希命中，换机器、重启服务都继续用已完成的段。
- GPU 锁是本机互斥（`docs/gpu-resource-lock-protocol.md`），只在至少一个地址是
  本机（`127.0.0.1` / `localhost`）时获取；纯远程配音不会阻塞本机 ComfyUI。
- 两台机器需要能访问同一个参考音频路径（`INDEXTTS2_PROMPT_WAV` / `INDEXTTS2_VOICE_MAP`），
  或把参考音频分别放到各自 `services/indextts2` 可见的位置。
- 跨机器访问时，非 Docker 启动的 indexTTS2 要加 `--host 0.0.0.0`
  （Docker 镜像已默认）；ComfyUI 同理需要 `--listen 0.0.0.0`，并放行 8787/8188 端口。

## M6 口播 / 数字人（文字转语音 + 口型同步）

M6 方案下口播分三种形态（都走本地栈，不另起 `factory.py`）：

| 形态 | API | 说明 |
|---|---|---|
| A. 口播音频 | `POST /api/tts/script` → `POST /api/tts/synthesize`（长文用 `POST /api/tts/jobs`） | Markdown/文本先口语化，再合成语音；`synthesize` 已吸收 `markdown/bgmMood/bgmVolume/format/projectId`；长文用 jobs 断点续跑 |
| B. 数字人口播视频（轻量） | `POST /api/videogen/live` | 脚本+参考脸+人设 → 分镜 I2V 成片（不要求口型模型） |
| C. 口型同步视频（重型） | `POST /api/videogen/lipsync` | 参考人像+口播音频 → 口型驱动 MP4；需 ComfyUI `lipsync.json` |
| D. PPT 数字人 | `POST /api/videogen/ppt` | Markdown → 一屏一观点幻灯片分镜 + 每页口播稿 + 可选 `presenter` 角落数字人小窗；`createJob=true` 直接排队成片（统一入口「数字人视频」→ PPT 数字人模式） |
| E. 爆款复刻 | `/api/reference/analyses*`、`/api/reference/remix/plan|jobs` | 爆款文案/参考片 → 钩子/结构/节奏/运镜/声音/留存/CTA/复刻公式 → 复用节奏出新片 |

> 旧别名（`/api/tts/voiceover*`、`/api/videogen/voiceover*`、`/api/videogen/pipeline`）仍可用，
> 但响应带 `Deprecation`/`Sunset` 头；`OPENREEL_LEGACY_API=0` 可整体关闭。新脚本与 UI 只用规范路由。

验收命令：

```bash
# TTS 健康/短文/任务 smoke
node scripts/tts-smoke.mjs --mode all --base http://127.0.0.1:4000 --tts http://127.0.0.1:8787

# 一键口播（CLI 串联：TTS -> 可选 lipsync）
node scripts/factory.mjs voiceover --file script.md --dry-run
node scripts/factory.mjs voiceover --file script.md --face uploads/face.png --voice-id default --emotion warm

# 已有音频 + 人像 -> 口型视频
node scripts/factory.mjs compose --face uploads/face.png --audio uploads/narration.wav --fps 25

# PPT 数字人（生成方案，不排队；可选 presenter 角落小窗）
curl -s -X POST http://127.0.0.1:4000/api/videogen/ppt \
  -H 'Content-Type: application/json' \
  -d '{"markdown":"# 标题\n## 小节\n- 要点","slideCount":6,"presenter":{"position":"right-bottom"}}'
curl -s -X POST http://127.0.0.1:4000/api/videogen/ppt \
  -H 'Content-Type: application/json' \
  -d '{"markdown":"# 标题\n## 小节\n- 要点","slideCount":6}'
```

口型工作流契约：`apps/server/comfy-workflows/lipsync.README.md`（token：`__IMAGE__`/`__AUDIO__`/`__FPS__` 等）。
模板骨架：`apps/server/comfy-workflows/lipsync.json.template`（需替换为真实 MuseTalk/Wav2Lip 节点后导出为 `lipsync.json`）。

M6 默认：`INDEXTTS2_SPEED=0.86`、`INDEXTTS2_EMOTION=warm`、`INDEXTTS2_EMO_GAIN=1.35`；术语读音表 `TTS_PRONUNCIATION_MAP`。

## LLM 与限额自动切换

服务端只认 OpenAI 兼容接口。默认指向 OpenCode 网关（`/inference/go/openai/v1`）。

启动时会同时探测两个账号并汇总**全部 free 模型**：

1. OpenCode Go（`OPENCODE_API_KEY` 或 auth.json）
2. personal/opencode（auth.json 的 `opencode.key` 或 `OPENCODE_FALLBACK_API_KEY`）

每个“账号 × free 模型”都是免费模型池里的一条路由。对话、AI 编辑器、分镜生成、
文章改编、提示词导演、语义高光和画面自检全部走同一套池子，自动分配，无需手动选模型。

- 429（限额）或 404（模型下线）只冷却当前模型（`OPENCODE_MODEL_COOLDOWN_MS`，默认 60 秒），
  下一次请求继续用同账号的下一个 free 模型。
- 401/402/**403** 属于账号级失败（例如 Go 未订阅会返回
  `permission_error: An active OpenCode Go subscription is required`）：整个账号冷却
  `OPENCODE_FAILOVER_RECOVERY_MS`（默认 10 分钟），立即切到另一个账号，403 不会抛给用户。
- 成功后的路由保持粘滞，避免多轮对话中途换模型；恢复窗口过后自动回探主账号。
- 网关返回的 `Retry-After` 若超过 5 秒（例如"16 天后恢复"），服务端不会傻等，而是立即失败，
  让上层走下一个免费模型或离线兜底。这是为了避免请求被挂死。
- 单次请求超时由 `OPENCODE_TIMEOUT_MS` 控制（默认 120000）。

## 画面与成片

分镜成片流水线：`draft → queued → running（逐场景画面+配音）→ composing（FFmpeg）→ done|failed`。

**默认风格：电影级写实（cinematic）**。分镜计划包含 `continuityBible`（全片摄影圣经：
地点年代、色调与色温、光源方向、镜头语言、材质与道具）和 `characters`（反复出现的人物，
每人一份**逐字复用**的固定外观 + 锚点肖像提示词 + 固定 seed）。`PromptDirectorService`
会在分镜生成后再做一次提示词导演：为每镜写 imagePrompt / videoPrompt / negativePrompt，
并把角色圣经、摄影圣经、胶片质感与"无文字/无卡通/无换脸"硬约束合并进 `promptPack`。
没有 LLM 时使用确定性兜底，不会阻塞渲染。

**链路（每镜）**：

1. **角色锚点**（一次性，`prepare`）：为每个角色生成 `anchor-<id>.png` 并缓存；
   后续所有含该角色的镜头都用它做参考图，避免换脸与服装漂移。
2. **分镜图**：优先本地 ComfyUI T2I（有角色参考图时走 IPAdapter 模板），
   失败才回退 `IMAGE_BASE_URL` 云端图像服务。
3. **视频**：有上一镜末帧时优先首尾帧工作流（`firstFrame = 上一镜末帧`、
   `lastFrame = 本镜分镜图`），实现末帧接首帧；没有末帧时走 I2V。工作流按
   **配置的模板 → LTX → Wan** 顺序自动尝试（LTX 在 CPU/低显存上也能跑，Wan
   需要更大显存），帧数按模型族自动取 4n+1（Wan）或 8n+1（LTX）。全部失败才回退
   FFmpeg 连贯帧序列/静帧电影运镜（推拉摇移 + 胶片颗粒 + 调色）。
   末帧由服务端抽取（`clip-<n>-last.png`）并传给下一镜；抽取时会跳过淡出黑帧，
   全黑片段不参与衔接。FLF2V 成功时直接把本镜分镜图记为下一镜首帧，边界逐像素一致。
4. **合成**：FFmpeg 统一 24fps、字幕与旁白，成片写入 `jobs/`。

**用户关键图片**：分镜计划里的 `referenceImage` / `mediaAssetRef`（或
`shotSpec.referenceImage`）会被解析成本地绝对路径。/api/videogen/scripts 与
`adapt_article_to_video` 工具支持 `keyImages` 数组与 `keyImageMode`
（`auto|keyframe|reference`）：图片 ≥ 镜头数时逐镜作为关键帧原样使用，
否则作为参考图交给 T2I（IPAdapter 不可用时自动走核心节点 img2img）。

任务完成后，成片卡片会显示 **角色锚点** 与 **分镜图** 缩略图（`GET /api/videogen/jobs/:id/assets`）。
未启用首尾帧视频时 `warnings` 会提示"镜头间以分镜图保证连续性"，视频模型失败的原因也会写进 `warnings`。

**文章改编**：`POST /api/videogen/scripts` 接收 `{ article, title?, targetDurationSec?, sceneCount?, aspectRatio? }`，
LLM 先重写为"钩子 → 展开 → 收束"的短片剧本并识别角色，再交给提示词导演规范化；
返回 `{ script, plan }`。AI Studio 输入框的 **文章改编** 按钮直接调用该接口并弹出分镜卡片；
Agent 也可调用 `adapt_article_to_video` 工具。

**纯本地模式**：设置 `LOCAL_ONLY=1`（或 `VIDEOGEN_LOCAL_ONLY=1`）后，云端图像/视频/BGM
全部禁用，只允许 ComfyUI、indexTTS2 与本地文件。LLM 仍走 `OPENCODE_*`；
要完全离线，把 `OPENCODE_BASE_URL` 指向本机 OpenAI 兼容端点即可。

**ComfyUI 工作流**：位于 `apps/server/comfy-workflows/`，API 格式 JSON，使用
`__PROMPT__` / `__NEGATIVE__` / `__WIDTH__` / `__HEIGHT__` / `__SEED__` / `__STEPS__` /
`__CFG__` / `__FRAMES__` / `__FPS__` / `__FIRST_FRAME__` / `__LAST_FRAME__` /
`__REF_IMAGE_1..3__` / `__CHECKPOINT__` / `__UNET__` / `__CLIP__` / `__VAE__` 等占位符。
M6 默认支持集（见 `pipeline.config.json` 的 `capabilities`）：
- ✓ `t2i-sdxl.json`、`t2i-img2img.json`、`t2i-ref-ipadapter.json`（SDXL + IPAdapter，节点已装）
- ✓ `i2v-ltx.json` / `flf2v-ltx.json`（LTX-Video 2B，ComfyUI 上限约 832×480 / 4s / 24fps / 8 steps，作为 FastMetal 失败时降级）
- ✗ `i2v-wan.json` / `flf2v-wan.json`（`models/unet/` 为空，缺 Wan 权重；服务按 LTX 优先，Wan 仅尝试后跳过）
- ✗ `t2i-flux.json`（缺 flux1-dev/ae 权重；不对外暴露）
- `skills/comfyui-autonomous/workflows/index.json`：`storyboard-first-frame` 可用；
  `storyboard-character-consistency`（缺 ControlNet/OpenPose）与 `storyboard-upscale-detail`
  （`upscale_models/` 为空）标记 `unavailable`，MCP `comfy_compose_and_run` 会显式拒绝并提示依赖，
  不会提交到 ComfyUI 等超时。
提交前会用 ComfyUI 的 `/object_info` 校对：模型文件缺失时自动改用已安装的同类模型（日志会说明替换），
整个模型目录为空或缺少节点插件时直接给出可操作的错误，而不是 ComfyUI 的 400 `value_not_in_list`。
ComfyUI 只使用公开 HTTP API（`/system_stats`、`/object_info`、`/prompt`、`/history/{id}`、`/view`、`/upload/image`），
不依赖自定义节点（IPAdapter 模板除外，需要 `ComfyUI_IPAdapter_plus`，失败会自动回退普通 T2I）。

> 旧的 Apple 幻灯片引擎（`local-compose`）仍保留为显式逃生舱，但不再出现在适配器列表，
> 也不会被默认选中。

### 两台机器分工（视频在 mac mini，配音在两台）

- **视频**：ComfyUI 跑在 mac mini（32GB 统一内存），API 服务端只需配置
  `COMFYUI_BASE_URL=http://<mac-mini>:8188`。参考图经 `/upload/image` 上传、镜头成片经
  `/view` 下载，不要求两台机器共享磁盘；每个镜头下载后由 API 服务端本机 FFmpeg 合成最终 MP4。
- **32GB 内存**：保持 `OPENREEL_RENDER_CONCURRENCY=1` 与 `VIDEOGEN_RESOLUTION=480`（默认 480p 审片档），
  一次只跑一个重任务。分段结果会即时落盘（`scene-N.mp4` + `clips.json`），
  进程重启或机器睡眠后从已完成镜头续跑。完整生产/验收清单见
  `docs/M6_Mac本地AI文生视频工厂技术落地方案.md`（档位 `m6-32gb`）。
  视频引擎由服务端自动侦测（`apps/server/src/videogen/device-route.ts`，结果见
  `GET /api/videogen/device`，也显示在 `/api/health` 的 `device` 字段）：
  - 当前 Intel Mac（`darwin/x64`，如 i5-1038NG7 / 32GB）：`route=legacy`，
    跳过 FastMetal 与 ComfyUI 本地视频扩散，只保留静帧/2.5D 视差/补帧/TTS/FFmpeg，
    不用于生成真视频（只有显式配置 `VIDEO_BASE_URL` 才调用外部 I2V）。
  - Mac mini M6 或其他 Apple Silicon（`darwin/arm64`，统一内存 ≥30GB）：`route=fastmetal`，
    优先用 FastMetal-5B-QAD 生成 **480p 审片源** T2V（需本机启动 `fastmetal-console`，默认
    `http://127.0.0.1:8766`，`FASTMETAL_MAX_EDGE=854` → 实际 832×480 / 121 帧 / 5.04s，
    下载后做 ffprobe 帧数/时长/分辨率校验；失败或不可用会回退 ComfyUI LTX I2V/FLF2V，
    失败原因写入 job warnings）；FastMetal 目前只有 T2V（无首帧/尾帧输入），首尾帧衔接与角色连续性仍由 ComfyUI 负责。
    **两阶段流程**：生成/合成固定 480p 审片成片（`reviewCutUrl` + `reviewStatus=pending`），
    经 `VideoEval`（`eval.passed`）和人工 `POST /api/videogen/jobs/:id/review` 通过后，
    `POST /api/videogen/jobs/:id/upscale` 才用 ffmpeg lanczos 输出 1280×720 H.264/AAC 发布版
    （`publishVideoUrl`/`publishRendition`），未审/驳回返回 409，前端按钮禁用并提示原因。
  - 可用 `VIDEOGEN_ROUTE=auto|legacy|comfyui|fastmetal` 强制覆盖；FastMetal 变量
    （`FASTMETAL_ENABLED`、`FASTMETAL_BASE_URL`、`FASTMETAL_FAST` 等）见 `.env.example`。
  每个镜头的 `kind_meta.deviceRoute` / `kind_meta.engine` 会记录实际路由与引擎。
- **配音**：两台机器都启动 `services/indextts2`，服务端配置
  `INDEXTTS2_URL=http://127.0.0.1:8787,http://<mac-mini>:8787`（或
  `INDEXTTS2_FALLBACK_URL`）。GPU 锁只在配置了本机 TTS 地址时获取，纯远程配音不会
  占用本机 ComfyUI 的锁；两台机器各自的 ComfyUI / indexTTS2 仍由各自机器的锁串行。

配音旁白会先经 `spoken-text` 归一化（去掉 Markdown、符号、镜头术语），再交给 TTS。

## 生成后质量自检（eval）

成片完成后自动运行 `VideoEvalService`，结果写入任务的 `eval` 字段并展示在成片卡片上：
- ffprobe 校验分辨率、帧率、时长、帧数、码率；
- ffmpeg `freezedetect` / `blackdetect` 统计静止与黑屏占比，专门拦截"PPT 式静态视频"；
- 可选多模态 LLM 视觉复评（默认在配置了 LLM Key 时开启，设 `VIDEO_EVAL_VISION=0` 关闭，
  `VIDEO_EVAL_VISION_MODEL` 可指定视觉模型）按抽帧给出画面质量/可观看性/动态感评分。

自检不达标时任务仍标记 `done`，但 `stage` 和 `warnings` 会给出评分与改进建议；可在卡片上点
"重新自检"，或让 AI 调用 `evaluate_videogen_job` / `revise_videogen_plan` 重新生成。

## 渲染队列

- 并发由 `OPENREEL_RENDER_CONCURRENCY` 控制（默认 1）。调大前先确认 CPU/内存与磁盘。
- 字幕：自动探测 FFmpeg 支持 `drawtext` → 用 drawtext；否则用生成的 `.ass` 走 libass；
  都不支持则跳过字幕（渲染不失败）。
- 字体：`FFMPEG_DRAWTEXT_FONT`（默认 macOS `PingFang SC`，其他 `sans`）。中文出现方块时
  先换这个变量。
- 进度可用 SSE：`GET /api/render/jobs/:id/events`。

## 480p 审片 → 720p 发布（两阶段门禁）

默认任务**不再直接生成 720p**，生成/合成固定 480p 审片档（16:9 为 854×480；FastMetal 32 对齐后源视频 832×480，
合成画布 854×480）：

1. `POST /api/videogen/jobs`（计划 `resolution` 缺省 480；`720` 请求或旧 `VIDEOGEN_RESOLUTION=720` 会降级为 480）
2. 生成引擎（FastMetal / ComfyUI / 图像视频客户端）只接收 480p 尺寸；`videogen-compose` 输出 480p
   审片成片并记录 `reviewCutUrl`、`reviewStatus=pending`，同时执行 `VideoEval`（`eval.passed`）。
3. 人工审核：`POST /api/videogen/jobs/:id/review`，body `{status: "approved"|"rejected"|"pending", notes}`；
   `approved` 需要 `eval.passed=true`，否则返回 409；非 approved 会清除已有发布版。
4. 高清化：`POST /api/videogen/jobs/:id/upscale` 校验来源为 480p 且 `reviewStatus=approved`，
   用 ffmpeg lanczos 输出 1280×720 H.264/AAC（保留音轨与时长），结果写入 `publishVideoUrl` / `publishRendition`；
   未审核或驳回返回 409。前端 `RenderedVideoCard` 在审核通过前禁用“转 720p 发布版”并显示原因。

实测（2026-12-24，M6，job `23d28e24-6e37-4bdf-9986-01450967b8b0`）：480p 审片成片 854×480 / 24fps /
132 帧 / 5.5s / H.264+AAC，VideoEval 96 分通过；pending 与 rejected 调 upscale 均 409；approved 后生成
1280×720 / 132 帧 / 5.5s / H.264+AAC 发布版，音频未丢失。

## 本地 AI 字幕（Whisper ONNX）

- 模型目录：`services/whisper/models/onnx-community/{whisper-tiny,whisper-large-v3-turbo_timestamped}/`
  （已加入 `.gitignore`；`bootstrap.mjs --only=whisper-fast,whisper-accurate --yes` 下载）。
- Vite 开发/预览服务器通过 `vite.config.ts` 的 `whisperModelsPlugin` 把 `/whisper-models/*` 映射到该目录；
  worker 优先本地加载，缺失时才回退 `VITE_WHISPER_MODEL_HOST`（默认 `https://media.openreel.video/models/`）。
- 离线验证：屏蔽 `media.openreel.video` 后，Chrome headless 通过 worker 转写本机合成 WAV：
  tiny(en) 4057ms / large-v3-turbo(en, webgpu) 8768ms / tiny(zh) 3962ms，均只访问 `/whisper-models/` 的 8 个文件，
  返回带时间戳文本。详见 `services/whisper/README.md`。
- 加载失败时 `AutoCaptionPanel` 给出本地模型下载/放置提示，并提供“切换为 Whisper Tiny（约 100MB）”按钮。

## 浏览器本地运行时资源（ffmpeg.wasm / MediaPipe）

- Vite 插件 `apps/web/vite-plugins/local-runtime-assets.ts` 在 dev/preview 提供并在 `build` 时打包：
  `/ffmpeg-core/`（`ffmpeg-core.js` + 32MB wasm）、`/ffmpeg-core-mt/`（多线程 core + `worker.js`）、
  `/mediapipe-assets/vision_bundle.cjs` 与全部 wasm（SIMD / non-SIMD）、`/mediapipe-models/*.tflite`。
- `packages/core/src/media/ffmpeg-fallback.ts` 本地优先；`crossOriginIsolated && SharedArrayBuffer` 时自动使用
  `@ffmpeg/core-mt`（含 `workerURL`）；仅当本地资源 404 或网络失败时回退 unpkg（可通过
  `VITE_FFMPEG_CORE_BASE` / `VITE_FFMPEG_CORE_MT_BASE` 覆盖）。桌面端仍走原生 FFmpeg，不加载 wasm。
- `packages/core/src/ai/person-segmentation-worker.ts` 本地优先加载 MediaPipe 资产与 `services/mediapipe/models`
  模型（可用 `VITE_MEDIAPIPE_ASSET_BASE` / `VITE_MEDIAPIPE_MODEL_BASE` 覆盖，`VITE_MEDIAPIPE_REMOTE_FALLBACK=0`
  禁用 CDN 兜底）；模型在 worker 内单例复用，120s 无帧后自动释放并在下次分析按需重载。
- 实测：本地 7 个资源 URL 均返回 200；`pnpm -C apps/web build` 产物包含 `dist/ffmpeg-core*`、
  `dist/mediapipe-assets`、`dist/mediapipe-models`；core 相关 15 个单测通过。

## 口型驱动（MuseTalk）当前状态

- `apps/server/comfy-workflows/lipsync.json` 是占位模板（`TODO_MuseTalk_Or_LipSync_Node`），MuseTalk 节点/模型
  尚未安装（数 GB，待确认后再安装）。后端 `inspectLipSyncWorkflow()` 检测占位/缺失节点：
  `GET /api/videogen/comfyui/environment` 返回 `lipSyncReady=false` + `lipSyncReason`；
  `POST /api/videogen/lipsync`（及兼容 `voiceover/compose`）直接返回 409 并说明原因，不会派发占位工作流。
- 前端“数字人成片”面板读取环境状态并显示“口型驱动（MuseTalk）：未配置”，当前使用参考人像 + 分镜 I2V/TTS
  生成演示型口播。按 `apps/server/comfy-workflows/lipsync.README.md` 导出真实工作流并设置
  `COMFYUI_LIPSYNC_WORKFLOW` 后自动解锁。

### MuseTalk 接入步骤（M6 优先，先 30 秒样片再长片）

> 下列为需要用户确认后执行的多 GB 安装步骤（本仓库不内置 MuseTalk 权重/节点）；未安装时保持上面的 409/禁用状态。

1. **路线 A：ComfyUI 口型节点（推荐，与现有 `/api/videogen/lipsync` 直接衔接）**
   - 将 MuseTalk/Wav2Lip 类 ComfyUI 自定义节点放入 `/Volumes/HD/ComfyUI/custom_nodes/`（网络受限时用 `codeload.github.com` zip 或白名单 `comfy_auto_install_deps`），按节点 README 在 ComfyUI venv 安装依赖并重启 `:8188`。
   - 权重放到节点约定目录（通常在 ComfyUI `models/` 下的 musetalk / sd-vae / whisper / dwpose / face-parse 子目录，数 GB；建议用 `aria2c` 从 hf-mirror 下载并核对 README 文件清单）。
   - 在 ComfyUI 里手动跑通「人像图 + 音频 → 口型视频」并 **Export (API)** 为 `apps/server/comfy-workflows/lipsync.json`，保留 `lipsync.README.md` 约定 token（`__IMAGE__` / `__AUDIO__` / `__FPS__` 等；输出节点用 SaveVideo/VHS_VideoCombine 均可）。
   - 设置 `COMFYUI_LIPSYNC_WORKFLOW=/abs/path/lipsync.json` 或替换默认文件，重启 API；`GET /api/videogen/comfyui/environment` 应返回 `lipSyncReady=true`。
2. **路线 B：MuseTalk-MLX（Apple Silicon 原生）**
   - 在独立 venv 安装 MuseTalk-MLX 及其 MLX/ffmpeg 依赖与权重（约数 GB），用其 CLI/服务先离线生成 30 秒样片；再按 `lipsync.README.md` 的 token 契约套一层工作流/脚本，或把结果经 `/api/files/` 回填到口播编排。
3. **验收口径**：先做 30 秒口播样片，检查口型同步、音画时长偏差 ≤1s、无黑帧/长冻帧（`POST /api/videogen/lipsync` 返回 `durationDriftSec/freezeRatio/blackRatio/warnings`），通过后再做长片。
4. **数字人预设配置**：`apps/server/config/digital-human-presets.json`（人设/服装/场景预设，`LIVE_PRESETS_JSON` 可覆盖）；`GET /api/videogen/live/presets` 返回预设与已保存参考脸，`POST /api/videogen/live/faces` 将上传参考脸落盘到 `<dataDir>/avatars/faces/` 并复用。

## 外部依赖与离线边界

| 依赖 | 当前用途 | 离线/纯本地替代 |
|---|---|---|
| `opencode.ai` 免费 LLM | 分镜脚本、口播稿改写、AI 对话、可选视觉复评 | `LOCAL_ONLY=1` **不会**禁用 LLM；完全离线请把 `OPENCODE_BASE_URL` 指向本地 OpenAI 兼容端点，或直接使用已有文案/关闭 `VIDEO_EVAL_VISION` |
| `media.openreel.video` | 旧 Whisper 模型源 | 已本地化为 `services/whisper/models` + Vite `/whisper-models/` |
| unpkg / jsdelivr / storage.googleapis.com | ffmpeg.wasm core、MediaPipe bundle/wasm、自拍分割模型 | 已本地化为 Vite `/ffmpeg-core*`、`/mediapipe-assets/` 与 `services/mediapipe/models`；仅本地 404/网络失败时回退 CDN |
| HuggingFace / hf-mirror | 模型下载 | 通过 `bootstrap.mjs`（aria2c）预下载到本地缓存；运行时 FastMetal RIFE/TAEH 已离线 |
| GitHub / codeload | ComfyUI custom nodes 安装 | `comfy_auto_install_deps` 白名单安装；运行时不依赖 GitHub |
| 云端图像/视频/BGM | `IMAGE_BASE_URL` / `VIDEO_BASE_URL` 等 | `LOCAL_ONLY=1` 时全部禁止；由 ComfyUI/FastMetal/indexTTS2/motion 本地承担 |
| indexTTS2 参考音色 | 零样本克隆 | 本地 `services/indextts2/samples/reference.wav` 或 `voices/<voiceId>.wav` |
| 发布平台凭据 | 发布插件 | 需在插件中心配置；`/api/publish/connectors` 与连接器卡片显示已连接/未连接/已过期，缺凭据发布会被拒绝并记录失败 |

## 发布与凭据安全

- 连接器是插件，位于 `plugins/publish-*`；在 **插件中心** 启用并填凭据，或用
  `OPENREEL_PLUGIN_<ID>_<KEY>` 环境变量兜底（优先级低于 UI 保存值）。
- 凭据写入 PostgreSQL 时用 `OPENREEL_SECRET` 做 AES-256-GCM 加密。**修改 `OPENREEL_SECRET`
  会让已保存的凭据无法解密**，需要在插件中心重新填写；服务端日志会提示"凭据无法解密"。
- 旧版本留下的明文凭据仍可读取，下次保存时自动升级为密文。
- `OPENREEL_DISABLE_PUBLISH=1` 可整体关闭发布接口（演示或对外暴露时建议开启）。
- B 站使用站内 UPOS 接口、小红书使用 Cookie，均可能随平台调整而失效；失败原因会写入发布记录。

## 性能与基准

- **性能基线**：M6 (arm64) 与 Intel 参考数据在 `docs/perf-baseline/core-m6-arm64.json`、`core-intel-x64.json`。
  回归一键命令：`pnpm verify:perf`（自动按平台选基线、跑 10 项基准并对比，阈值 15%，超过即非零退出；
  等价于 `PERF_OUT=... pnpm -C packages/core perf:report` +
  `node packages/core/perf/compare.mjs <baseline> <current>`）。待办与逐项记录见 `docs/performance-optimization-todo.md`。
- **浏览器内存/导出压测**：`pnpm verify:stress` 运行 `scripts/verify/stress.mjs`，在无头 Chrome 中循环播放并连续导出（默认 10 分钟 + 10 次），CDP 采样 GC 后 JS 堆、DOM 节点/监听器与 rAF 帧率并输出 JSON 报告；快速模式 `pnpm verify:stress --smoke`（12s + 2 次导出）。需先构建 `apps/web/dist`（脚本在 preview 不可达时会自动拉起）。
- **Worker 观测**：`packages/core/src/workers/rpc.ts` 的 `WorkerRpcClient.stats()` 与 `onEvent`
  输出统一结构化诊断（`json` 行：fallback 原因、超时、错误、pending 峰值等）；旧 worker 路径也统一走
  该统计，便于定位主线程卡顿与回退原因。Whisper 使用 `apps/web/src/workers/whisper-client.ts`
  单例 worker（120s 空闲自动释放）；MediaPipe 人物分割模型在 worker 内复用并 120s 空闲释放。
- **WASM / 本地资源**：`scheduleWasmPreload()` 在浏览器空闲时预热 FFT/WAV/beat WASM；
  ffmpeg.wasm 与 MediaPipe 资产全部本地优先（见“浏览器本地运行时资源”），不依赖 CDN。
- **WebGL / ImageBitmap 复用**：`video-effects-engine.ts` 与 `color-grading-engine.ts`
  复用同一 source texture 与 FBO 附件（L2），dispose/resize 时释放；`playback-engine.ts`
  在切换展示帧、seek 立即帧与 stop/clearBuffer 时关闭上一帧 ImageBitmap，`frame-ring-buffer.ts`
  与 `frame-cache.ts` 驱逐/清空时立即 `close()`，避免长播放与连续导出后位图堆积。
- **生成侧实测（M6 32GB）**：FastMetal 480p 审片档（832×480, 121 帧/5.04s, fast）单次约 112–130s，
  原 720p 直出基线约 168.9s；默认先生成/合成 480p 审片版，审核通过后才由 ffmpeg 高清化为 720p 发布版，
  不重新运行生成模型。indexTTS2 在 CPU 上 RTF≈7.5，长旁白请预留时间（详见 TTS 文档）。

## 自检清单

```bash
curl -s http://localhost:4000/api/health | jq
# ok=true, ffmpeg=true, db=true, llm.keyConfigured=true

curl -s http://localhost:4000/api/tts/adapters | jq
# 至少应有 mock；配好 Key / 服务后会出现对应适配器

curl -s http://127.0.0.1:8787/health        # indexTTS2：engine/indextts-2.5, fallback:"", device:cpu, voices
curl -s http://127.0.0.1:8766/api/status    # FastMetal model_ready=true
curl -s http://127.0.0.1:8188/system_stats | head -c 200  # ComfyUI
curl -s http://localhost:4000/api/videogen/comfyui/environment  # lipSyncReady/lipSyncReason + 节点
./start.sh --check-only                     # 5 个本地服务健康探活
node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict
node skills/video-pipeline/scripts/monthly-check.mjs   # 月度巡检：磁盘/模型缓存/版本/外部源

curl -s http://localhost:4000/api/llm/models | jq '.[0:5]'
# 网关连通性与可用模型
```

## 故障排查

| 现象 | 先检查 | 处理 |
|---|---|---|
| AI Studio 显示"无法连接服务器" | `curl /api/health`、`PORT`、`OPENREEL_CORS` | 改服务器地址（面板齿轮）或把编辑器地址加入 CORS |
| 成片卡片黑屏/"成片无法加载" | `curl -I /api/files/jobs/<id>.mp4` | 确认文件仍在 `~/.openreel/server/jobs`；服务重启后再点"重新加载" |
| 浏览器控制台报 COEP/CORP 拦截 | `/api/files/*` 响应头 | 服务端已设置 `Cross-Origin-Resource-Policy: cross-origin`，不要用反向代理把它覆盖掉 |
| 配音是"滴滴"提示音 | `GET /api/tts/adapters` | 说明只有 `mock`：检查 indexTTS2 服务（`/health`）并确认 `INDEXTTS2_URL`，然后重启服务端 |
| indexTTS2 已启动但没被使用 | 服务端启动日志、`/api/tts/adapters` | 适配器在启动时注册：先起 indexTTS2，再重启服务端 |
| 日志出现 `429`/`402`/`401` | `OPENCODE_FALLBACK_*` | 配置备用账户，或等额度恢复；超长 `Retry-After` 会被快速失败 |
| 字幕没烧进成片 | `ffmpeg -filters \| grep -E 'drawtext\|subtitles'` | 换带 libfreetype/libass 的 FFmpeg，或设置 `FFMPEG_PATH` |
| 中文字幕显示方块 | `FFMPEG_DRAWTEXT_FONT` | 设成系统已装中文字体（如 `PingFang SC`、`Noto Sans CJK SC`） |
| 发布报"凭据无法解密" | `OPENREEL_SECRET` 是否改过 | 在插件中心重新填写该平台凭据 |
| ComfyUI 报 `value_not_in_list` / 工作流被拒绝 400 | ComfyUI 的 `models/` 目录、服务端日志 | 服务会自动改用已安装的同名模型；同类模型为空时按错误提示放入模型（如 `models/checkpoints`）或用 `COMFYUI_*` 指定，亦可换 `COMFYUI_T2I_WORKFLOW` 模板 |
| `pnpm` 报 `ERR_PNPM_PNPM_ENGINE_IDENTITY_UNVERIFIABLE` | pnpm 版本 | 用 corepack 切到 `pnpm@11.7.0`，或删除自定义 pnpm 包装器 |
| 端口被占用 | `PORT`、Vite `--port` | 换端口时同步改 `OPENREEL_CORS` 与面板里的服务器地址 |

## 长文视频（无镜头数 / 时长上限）

- MD/TXT 正文不再按 12,000 字符截断；`POST /api/videogen/scripts` 接收完整文章。服务端按段落切成约 4,000 字符的段依次改编，每段完成即写入 PostgreSQL 检查点；服务重启后从缺失段继续，不会重跑已完成段落。
- 镜头数量由模型根据台词和关键分镜需要决定，不再限制 12 个镜头、单镜 60 秒或全片 300 秒。PromptDirector 按批处理全部镜头，单次输出预算不会变成镜头上限。
- 长文需要更大的 HTTP 请求体：服务端 JSON body 上限已提高到 50 MB，前端附件上限 20 MB。普通聊天附件也不再静默截断前 60,000 字符。
- 渲染耗时随镜头数增长；目标机器为 M6 / 32GB。成片编码超时按片长 ×20 计算，不再固定 1 小时上限。
- 可调参数：`VIDEOGEN_SCRIPT_SECTION_CHARS`（默认 4000）、`VIDEOGEN_SCRIPT_MAX_TOKENS`（默认 16000）、`VIDEOGEN_DIRECTOR_BATCH_SIZE`（默认 12，内部批大小，不是总镜头上限）、`VIDEOGEN_DIRECTOR_MAX_TOKENS`（默认 12000）。

## 关键帧 → 24fps 视频（I2V / 补帧）

当你已经有关键帧图片（分镜首帧/角色锚点图），但还没有中间帧时，可通过本地链路补成 24fps 视频：

**推荐（真实动态帧）**：启动本地 ComfyUI，并配置服务端：

```ini
COMFYUI_BASE_URL=http://127.0.0.1:8188
# 或
VIDEOGEN_PROVIDER=comfyui
```

项目内置了 ComfyUI API 工作流模板（`apps/server/comfy-workflows/`）：
- `i2v-wan.json` / `flf2v-wan.json`：Wan 单关键帧 / 首尾帧约束（需要 Wan 模型）
- `i2v-ltx.json` / `flf2v-ltx.json`：LTX-Video 单关键帧 / 首尾帧约束（CPU 可行）
- `t2i-sdxl.json` / `t2i-flux.json` / `t2i-ref-ipadapter.json` / `t2i-img2img.json`：文生图 / 参考图

服务端会自动按 `LTX → Wan` 尝试这些模板（显式配置的 `COMFYUI_I2V_WORKFLOW` /
`COMFYUI_FLF2V_WORKFLOW` 优先），并按模型族自动取帧数与分辨率对齐。
CPU 上建议 `COMFYUI_VIDEO_MAX_EDGE=512` 控制单段耗时。

调用方式（服务端运行时）：

```bash
# 单张关键帧 -> 24fps 视频
bash scripts/animate-keyframes.sh \
  --keyframe /abs/path/keyframe.png \
  --prompt "cinematic slow push-in, natural motion" \
  --duration 4 --fps 24 --width 1280 --height 720

# 首帧+末帧（两张关键帧）-> 24fps 视频
bash scripts/animate-keyframes.sh \
  --keyframe /abs/path/start.png \
  --keyframe /abs/path/end.png \
  --prompt "character turns head and smiles naturally" \
  --duration 4 --fps 24
```

也可直接调 API：

```bash
curl -X POST http://127.0.0.1:4000/api/videogen/animate \
  -H 'Content-Type: application/json' \
  -d '{"keyframes":["/abs/keyframe.png"],"prompt":"natural motion","fps":24,"durationSec":4,"width":1280,"height":720}'
```

生成策略（自动降级）：
1. **ComfyUI I2V/FLF2V**（本地，真实动态帧，推荐）
2. **VIDEO_BASE_URL I2V 网关**（可接本地/远程兼容接口；`framepack/wan2gp/local` 风格可用 generic 契约桥接）
3. **本地帧序列补帧**（ffmpeg 从关键帧派生运动帧 + minterpolate 插值到 24fps）
4. **静帧运镜兜底**（保证不会黑屏）

FramePack / Wan2GP：适合低显存机器运行视频模型。若你用它们导出了关键帧序列/视频，可直接作为素材导入；若封装了 HTTP 网关，可通过 `VIDEO_BASE_URL` + `VIDEO_PAYLOAD_STYLE=local` 接入。

### 独立批处理：相邻关键帧 → 多段视频 → 一条成片

不启动 OpenReel 服务端、直接对本地 ComfyUI 批量渲染时，用 `scripts/keyframes-to-video.py`
（仅依赖 Python 标准库与 ffmpeg）：

```bash
# 预览配对与每段提示词，不调用 ComfyUI
python3 scripts/keyframes-to-video.py --frames-dir frames --dry-run

# 正式渲染：01+02、02+03…每对渲染一段，最后 FFmpeg 拼接成一条 MP4
python3 scripts/keyframes-to-video.py --frames-dir frames --prompts prompts.json \
  --width 832 --height 480 --length 81 --fps 16 --out out/keyframes.mp4
```

- 关键帧按自然顺序命名（`01.png`、`02.png`…），相邻两张必须分辨率一致。
- `prompts.json` 是文本模型阶段产出的《相邻关键帧过渡清单》，支持数组（按配对顺序）、
  对象（键为 `01-02` / `01.png` / 序号）或 `{"prompt","negative","seed"}` 对象。
- 默认使用 `apps/server/comfy-workflows/flf2v-wan.json`，也可用 `--workflow` 指向自己从
  ComfyUI 导出的 `workflow_api.json`。
- 工作流里的模型占位符（`__UNET__` / `__CLIP__` / `__VAE__` / `__CHECKPOINT__`）在未指定时
  会自动改用 ComfyUI 已安装的同类模型；也可用 `--unet/--clip/--vae/--checkpoint` 显式指定。
- `--resume` 跳过已渲染的分段，`--limit N` 只跑前 N 对，中间文件默认在
  `<成片目录>/.keyframes-work/`。
- 没有视频模型或只想先看效果时，加 `--engine ffmpeg`：不调用 ComfyUI，直接用
  `minterpolate` 在相邻关键帧之间插值并拼接（例如
  `python3 scripts/keyframes-to-video.py --frames-dir out/demo-frames --engine ffmpeg --fps 24 --duration 4`）。
- **无 GPU 的 Intel Mac**：用 LTX-Video 2B（CPU 可行的首尾帧模型），工作流模板为
  `apps/server/comfy-workflows/flf2v-ltx.json`。需要：
  `models/checkpoints/ltx-video-2b-v0.9.5.safetensors`（含 VAE）、
  `models/text_encoders/t5xxl_fp16.safetensors`，并以 `--force-fp16` 启动 ComfyUI
  （32GB 内存下 fp32 会爆内存）。示例：
  `python3 scripts/keyframes-to-video.py --frames-dir frames --workflow apps/server/comfy-workflows/flf2v-ltx.json --width 512 --height 320 --length 25 --fps 25 --steps 20 --cfg 3`
  在 Intel i5（无 GPU）上实测：512×320、25 帧、12 步约 7–30 分钟/段（受机器负载影响）。

