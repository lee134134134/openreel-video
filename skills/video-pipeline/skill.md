# Video Pipeline Skill

整条本地 AI 视频流水线的**编排契约与运行档位**：免费模型只做结构化编排，
固定脚本/工作流负责执行；同一时刻只允许一个重型模型驻留。目标机是
Apple Mac mini M4（24GB 统一内存），本机 Intel 档位仅用于开发兼容。

配套技能：[`skills/ppt-design`](../ppt-design/skill.md)（分镜 Schema、校验器、ComfyUI 最小闭环）、
[`skills/ai-fde-hub`](../ai-fde-hub/README.md)（文章 → 口播稿 → 剧本/分镜 → 分发 → 质量门），
统一入口路由见 [`skills/video-director/SKILL.md`](../video-director/SKILL.md) 与 [`docs/server-api.md`](../../docs/server-api.md)。

## 编排契约（轻模型只做轻活）

| 层 | 允许做 | 禁止做 |
| --- | --- | --- |
| opencode-go 免费模型 | 拆稿、分镜 JSON、生图 Prompt、TTS 分段、参数注入、失败后修 JSON | 自由拼 shell、猜 ComfyUI 节点图、临时发明节点 ID |
| `validator.mjs` | 字数压缩、自动分页、版式回退、风格后缀 | 调用模型 |
| ComfyUI 固定工作流 | 按 `mapping.json` 注入参数后执行 | 由 LLM 动态改图 |
| FFmpeg / 前端 | 排版、卡片、zoompan、音画合成 | 生成内容 |

唯一允许改节点绑定的地方是 `skills/ppt-design/comfy/mapping.json`；工作流模板在
`apps/server/comfy-workflows/`。模型输出必须先过 Schema，再过程序化 validator。

## 运行档位（pipeline.config.json）

| 项 | `m6-32gb`（目标 M6） | `m4-24gb` | `intel-32gb`（本机） |
| --- | --- | --- | --- |
| ComfyUI 启动 | `--force-fp16 --lowvram --use-pytorch-cross-attention` | 同左 | `--cpu` |
| 内存预算 | 32 GB（预留 6 GB，重型模型 1 个） | 24 GB（预留 5 GB） | 32 GB（预留 8 GB） |
| 出图 | ≤1280×720，8 steps，euler | 同左 | ≤768×768 |
| 视频片段 | ≤832×480，≤4s，24fps | 同左 | ≤512×512 |
| TTS | indexTTS2 · speed 0.86 · emotion warm · mp3 | 同左 | 同左 |
| 成片 | 默认 720p，上限 1080p | 同左 | 同左 |
| 运镜 | zoom 100%~106%，平移 ≤5%，入场 0.35~0.5s | 同左 | 同左 |

档位按 `platform + arch + 内存` 自动匹配（arm64 ≥30GB 命中 `m6-32gb`，16–29GB 命中
`m4-24gb`），也可 `--profile` 指定。
**严禁** TensorRT / Tela 等 CUDA 强依赖插件；配置里 `forbiddenAccelerators` 会在体检时报告。

## 串行资源调度

固定顺序：`text → tts → comfyui → ffmpeg`。

- 一次只提交一个 ComfyUI 任务，等它完成取回结果后再提交下一个
  （`render-blank.mjs` 默认持有 `comfy/.render.lock`，并发调用会被拒绝）。
- TTS 全部段落完成后再进出图；出图完成后再进 FFmpeg。
- Apple Silicon（M6 32GB / M4 24GB）用 `skills/video-pipeline/scripts/start-comfyui-mps.sh`
  启动 ComfyUI（固定 `--force-fp16 --lowvram --use-pytorch-cross-attention`；Intel 仍用根目录
  `scripts/start-comfyui.sh`）。
- 失败重试用 `retry` 配置：3 次，指数退避 2s/8s/20s，JSON 解析失败先修复再重试。
- 分镜状态、音频时长、资产路径写入 `state.file`（版本号绑定），支持单页局部重跑。

## 环境体检

```bash
# 当前机器
node skills/video-pipeline/scripts/doctor.mjs

# M4 部署验收：警告也计入失败
node skills/video-pipeline/scripts/doctor.mjs --profile m4-24gb --strict

# 机器可读
node skills/video-pipeline/scripts/doctor.mjs --json
```

Agent/脚本统一入口：`node bin/openreel.mjs doctor --json`（转发 `doctor.mjs`，stdout
为纯 JSON，可被 AI Studio/脚本消费）；`openreel look <job|video>` 调 `/api/render/look`
（本地文件先上传 `/api/uploads`，job id 或 `/api/files/...` 直接传入），`openreel render <job>`
查询 `/api/render/jobs/<id>`，`openreel media probe <file>` 本地 ffprobe。默认服务
`http://127.0.0.1:4000`，用 `--server` 或 `OPENREEL_SERVER_URL` 覆盖；服务不可达时退出码 1 并提示启动服务。
CLI smoke：`pnpm cli:smoke`。完整用法见 `docs/AGENT-GUIDE.md`。

检查项：Node 版本、平台/架构/内存、ComfyUI 可达性与设备、启动参数、Checkpoint、
视频模型、核心/可选节点、indexTTS2、FFmpeg、磁盘、本地 skills、ComfyUI 目录。
**只读**，不下载、不启动、不修改。

## 模型完整性（`models.lock`）

```bash
# 校验本地模型哈希/大小/缺失（默认 verify；失败退出码 1，--json 纯 JSON）
node skills/video-pipeline/scripts/models-lock.mjs verify --json
# 仅在批准的模型安装/升级后重新生成清单
node skills/video-pipeline/scripts/models-lock.mjs generate
node scripts/models-lock-smoke.mjs   # fixture：篡改/缺失/改大小检出
```

- 覆盖 ComfyUI `models/**`（checkpoint/VAE/upscaler/ControlNet/IP-Adapter/LTX/T5 等）
  与 `services/{whisper,mediapipe,motion}/models`、`services/indextts2/checkpoints`；
  清单内路径 token 为 `${COMFYUI_DIR}/...` 与 `${REPO_ROOT}/...`，不含绝对家目录。
- 下载/安装仍只允许走 `node skills/video-pipeline/scripts/bootstrap.mjs --only=<id> --yes`
  （hf-mirror / aria2c 流程）；禁止手写 `curl`/`git clone`/`pip install` 拉模型。
- 校验报 `missing` 或 `mismatches`（`size`/`sha256`）时先停下排查，不得继续生成/发布。

## 音频后处理（`audioEnhance`，纯本地 FFmpeg）

- 可用入口：`/api/tts/synthesize`、`/api/tts/jobs`（最终合并 MP3 在 `loudnorm` 前）、
  `/api/render/transcode`、`/api/render/assemble`（分块渲染仅在 concat 后施加一次）、
  `/api/render/look`（只读预览 `enhanced` 统计）。
- 预设：`voice`（`true` 等价，默认；highpass 80 + afftdn nr=12 nf=-35 + EQ 220Hz -1.5dB /
  3kHz +2.5dB）、`voice-strong`（更强降噪 + 3kHz/6.5kHz）、`denoise`（仅 afftdn；
  不改频响，注意保留低频时使用）。对象可覆盖 `noiseReduction`/`noiseFloorDb`/
  `highpassHz`/`equalizer`（≤8 段）；越界值被忽略（不静默截断）。
- 报告：`LookVideoResult.audio` 与 `VideoEvalReport.audio` 暴露 `noiseFloorDb`/
  `rmsLevelDb`/`peakLevelDb`/`spectrumPath`/`spectrumUrl`（`astats` + `showspectrumpic`），
  有音频时 checks 增加 `audio_signal`；Look 传 `audioEnhance` 额外返回 `enhanced` 前后对比。
- 证据脚本：`pnpm audio:evidence`（生成确定性带噪样本、raw / voice-only / voice /
  voice-strong / denoise 的 `ebur128` + `astats` + 频谱 PNG + 可试听 MP3/WAV 与
  `evidence.json`，默认输出 `/tmp/openreel-audio-enhance-evidence`）。
- 视觉/抠像/人脸/美体 action 评估（P1-3-2）见 `docs/local-media-vision-actions.md`：
  当前仅设计，不新增模型或生产 action。

## 依赖按需更新

组件清单在 `pipeline.config.json` 的 `components`（ComfyUI 自定义节点 + 模型文件）。

```bash
# 只看已装/缺失
node skills/video-pipeline/scripts/bootstrap.mjs --check

# 预览将要执行的命令（默认，不修改任何东西）
node skills/video-pipeline/scripts/bootstrap.mjs

# 确认后真正安装/更新
node skills/video-pipeline/scripts/bootstrap.mjs --yes
node skills/video-pipeline/scripts/bootstrap.mjs --only model-vae-ft-mse --yes
```

安全约束：默认只预览；`--yes` 才执行；git/curl 以参数数组调用，不拼 shell；
目标必须位于 `${COMFYUI_DIR}` 内；下载前检查磁盘余量；安装节点后需重启 ComfyUI。
Skill 本身随仓库版本更新（`git pull`），不单独下载。

## 质量口径

- **语言**：indexTTS2 逐句合成，语速 0.86、情感 warm；参考音色只在首次编码后复用缓存。
  `/health` 的 `fallback` 非空说明当前是应急引擎（如 `macos-say`），音质不达标。
- **画面**：ComfyUI 只出图/短镜头，文字、卡片、运镜全部在渲染层完成；提示词严禁文字。
- **成片**：默认先出 480p 审片版（16:9 目标 854×480，FastMetal 32 对齐为 832×480），
  经 `VideoEval` 自检 + 人工审核通过后才允许 `/videogen/jobs/:id/upscale` 高清化为 720p 发布版
  （1920×1080 上限，不重新跑生成模型）；静态镜头用 100%~106% 缓动推拉，避免「PPT 式静态视频」。

## 性能与资源

- **基准/回归**：`docs/perf-baseline/` 存 M6 与 Intel 基线；改动渲染/解码/效果/WASM 后运行
  `pnpm verify:perf`（自动按平台选择基线并运行 10 项基准与对比，确认无 >15% 回退；底层为
  `PERF_OUT=... pnpm -C packages/core perf:report` + `node packages/core/perf/compare.mjs <baseline> <current>`）。
  逐项清单见 `docs/performance-optimization-todo.md`。
- **资源调度**：ComfyUI / FastMetal / indexTTS2 共用 GPU 资源锁串行；浏览器端重型 worker/GPU 任务
  与预览争用需按 `docs/performance-optimization-todo.md` M3/M4 处理，后台分析（Whisper/分割）优先让出资源。
- **本地运行时**：ffmpeg.wasm core、MediaPipe 资产/模型、Whisper ONNX 均本地优先（`apps/web/vite-plugins/local-runtime-assets.ts`、
  `services/mediapipe/models`、`services/whisper/models`），CDN/远端仅作可关闭兜底；WASM 在空闲时预热
  （`scheduleWasmPreload`），Worker RPC 通过 `stats()`/`onEvent` 输出结构化诊断。
- **生命周期**：WebGL2 source texture/FBO 复用并在 dispose/resize 释放；`ImageBitmap` 在帧缓冲驱逐、
  展示帧切换、seek 立即帧与 stop/clearBuffer 时关闭（M2），避免长播放与连续导出后显存/位图堆积。
- **实测（M6 32GB）**：FastMetal 480p fast 121 帧/5.04s 约 112–130s，720p 直出基线约 168.9s；
  审片通过后 720p upscale 只做 ffmpeg 转码（1280×720 H.264/AAC，时长与 480p 一致）。

## 已知限制

- 本机是 Intel x86_64 + CPU，**无法验证 MPS**；`m6-32gb` / `m4-24gb` 档位的设备/启动参数检查要在对应 Apple Silicon 机器上跑 `--strict` 验收。
- ComfyUI 运行实例若不是目标启动参数，体检会判失败（Apple Silicon 档位）。
- 自动下载需要显式 `--yes`，不会在主流程里悄悄拉模型。
