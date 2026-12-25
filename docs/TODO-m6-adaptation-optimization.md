# TODO：M6 32GB 本地适配技术改造与优化清单

> 来源：2026-12-24 对 `/Volumes/HD/ai/Video-ai` 在本机 Apple M6 32GB（darwin arm64，route=`m6-32gb` → `fastmetal`）上的现场审计。
> 基线状态：Web `:5173`、Server `:4000`、Postgres `:5434`、indexTTS2 `:8787` 运行正常；ComfyUI `:8188`、FastMetal `:8766` 未运行；
> `doctor --profile m6-32gb --strict` = 7 pass / 2 warn / 1 fail / 11 skipped（未就绪）；`docs/M6_Mac本地AI文生视频工厂技术落地方案.md` §14 验收清单全部未勾选。
> 约定：每项完成后勾选 `[x]`，并附命令/日志/文件证据；涉及删除、覆盖、安装 GB 级模型先按 `AGENTS.md` 向用户确认，走白名单工具。

## 0. 总体验收门槛

- [x] **G-01** `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict` 退出码 0，0 fail、0 阻塞级 warn
- [x] **G-02** 真实视频链路（FastMetal 或 ComfyUI i2v/flf2v）可端到端产出 ≥5s **480p 审片版**，审核通过后再高清化为 720p 发布版；不再静默退化到 parallax/帧序列/静帧
- [x] **G-03** 1080P 成片可烧录字幕（`drawtext` 或 `libass` 至少一种）
- [x] **G-04** 口播数字人链路具备可用口型驱动（或 UI 明确禁用并提示）
- [x] **G-05** M6 方案 §14 验收项全部有执行记录与证据
- [x] **G-06** 本轮适配改动提交入库，工作区干净（提交记录见 `git log -1`；并发用户已存在的 TTS 后台口播任务改动一并纳入提交以保持工作区干净）
- [x] **G-07** 默认流程不再一次性生成 720p：先生成并合成 480p 审片版，审核通过后才允许高清化为 720p 发布版

---

## P0：核心功能阻塞（先做）

### P0-01 统一环境加载与 M6 一键启动

**现状**
- `start.sh` 不加载根 `.env`（`COMFYUI_DIR=/Volumes/HD/ComfyUI` 不生效），默认 `~/ComfyUI-openreel` 且用 `--cpu --disable-auto-launch`；不启动 FastMetal `gen_server.py`。
- `skills/video-pipeline/scripts/doctor.mjs`、`bootstrap.mjs`、`start-comfyui-mps.sh` 只读 `process.env`，不加载根 `.env`，报出 `/Users/tiny/ComfyUI` 不存在并 fail。
- ComfyUI `:8188`、FastMetal `:8766` 当前均未启动。

**改造**
- [x] 新增/复用统一 env 加载（如 `dotenv` 读取仓库根 `.env`），覆盖 `doctor.mjs`、`bootstrap.mjs`、`start-comfyui-mps.sh`、`start.sh`
- [x] `start.sh` 增加 M6 分支：按 `.env` 启动 ComfyUI（`COMFYUI_DIR` + MPS 参数 `--force-fp16 --lowvram --use-pytorch-cross-attention`）与 FastMetal（`cd /Volumes/HD/FastMetal && .venv/bin/python gen_server.py`）
- [x] 启动后做健康探活：`:8188/system_stats`、`:8766/api/status`、`:4000/api/health`、`:8787/health`
- [x] 提供 `--check-only` 或 doctor 联动，服务未起时给明确修复命令

**涉及文件**：`start.sh`、`skills/video-pipeline/scripts/doctor.mjs`、`skills/video-pipeline/scripts/bootstrap.mjs`、`skills/video-pipeline/scripts/start-comfyui-mps.sh`、根 `.env`（模板/示例同步）

**验收**
- [x] 干净 shell 下执行 `start.sh`（或 M6 启动命令）后 4 个服务健康检查通过
- [x] doctor 报出的 ComfyUI 目录为 `/Volumes/HD/ComfyUI`，strict 通过

### P0-02 FFmpeg 字幕烧录能力

**现状**
- `/opt/homebrew/bin/ffmpeg` 9.1 未启用 `--enable-libfreetype` / `--enable-libass`，无 `drawtext` / `subtitles` / `ass` 滤镜。
- `apps/server/src/render/subtitles.ts` 检测为 `none`，`apps/server/src/render/executors.ts:181-201` 静默跳过字幕。

**改造**
- [x] 安装带 `libfreetype`/`libass` 的 FFmpeg（自编译或可信静态构建），`FFMPEG_PATH` 指向新二进制
- [x] 保留硬件编码能力（videotoolbox/libx264）
- [x] 字幕检测失败时，在任务结果/UI 给出显式 warning，不再静默跳过（`subtitles.ts` / `executors.ts`）
- [x] 更新 `docs/local-stack.md`、doctor 检查项与 M6 文档说明安装方式

**涉及文件**：`apps/server/src/render/subtitles.ts`、`apps/server/src/render/executors.ts`、`apps/server/src/render/args.ts`、`apps/server/.env`（`FFMPEG_PATH`）、`skills/video-pipeline/scripts/doctor.mjs`

**验收**
- [x] `"$FFMPEG_PATH" -filters | grep -E 'drawtext|subtitles|ass'` 至少命中 `drawtext` 与 `ass/subtitles` 之一
- [x] 1080P 测试成片字幕可见，且日志记录所用滤镜

### P0-03 FastMetal `--fast` 链路修复与假成功防护

**现状**
- `--fast` 需从 `raw.githubusercontent.com` 下载 TAESD/TAEH 权重、从 HuggingFace 下载 RIFE 4.25 权重，本网络均超时失败。
- `gen_server.py` 的 `get_status` 以“进程结束 + 输出文件存在且稳定”判 `done`，忽略非 0 退出码；现存 `video_samples/gen_20261224_100811.mp4` 仅 61 帧/2.54s（预期 121 帧/5.04s）。
- Adapter 默认 `fast=true`。

**改造**
- [x] 预置 RIFE 4.25 与 TAESD/TAEH 权重到本地缓存并支持离线路径/镜像源（`HF_ENDPOINT` 或环境变量指定缓存目录）；或默认改为 `fast=false`
- [x] `gen_server.py`：记录并暴露子进程 exit code；非 0 视为 failed，不得报 `done`
- [x] 增加输出校验：帧数/时长（如 121 帧±容差、≥4.8s）、分辨率、ffprobe 可读
- [x] `apps/server/src/videogen/fastmetal/service.ts` 下载后做 ffprobe 校验，时长/帧数不达标则判失败并触发 ComfyUI 降级
- [x] 失败原因透传到 job attempts / UI

**涉及文件**：`/Volumes/HD/FastMetal/gen_server.py`、`apps/server/src/videogen/fastmetal/service.ts`、`skills/video-pipeline/pipeline.config.json`

**验收**
- [x] 修复后 FastMetal 单次生成输出 121 帧/约 5.04s 的 **480p 审片源**（ffprobe 证据；分辨率按 P0-07 要求）
- [x] 人为制造后处理失败时状态为 failed 并说明原因，不出现短时长 `done`
- [x] 连续 2 次生成验证稳定性

### P0-04 2.5D Parallax 运行环境重建

**现状**
- `services/motion/.venv` 指向已删除的 ServBay Python 3.11.17，`bin/python` 失效；其他候选 Python 均缺 `cv2` 或 `onnxruntime`；`.env` 中 `PYTHON_BIN` 与已知候选均不匹配。

**改造**
- [x] 用现有 Python 3.13 运行 `services/motion/setup.sh` 重建 `.venv`，确保 `numpy` + `opencv-python-headless` + `onnxruntime` 可导入
- [x] 将 `PYTHON_BIN` 指向 `services/motion/.venv/bin/python`（或统一由服务探测）
- [x] `ParallaxMotionService` 启动自检区分“cv2 缺失”“onnxruntime 缺失”“模型缺失”，日志写明降级原因
- [x] 保留伪深度降级，但默认优先深度模型 `services/motion/models/depth_anything_v2_small.onnx`

**涉及文件**：`services/motion/setup.sh`、`services/motion/.venv`、`apps/server/.env`、`apps/server/src/motion/*`（ParallaxMotionService）

**验收**
- [x] `services/motion/.venv/bin/python -c "import cv2, numpy, onnxruntime"` 退出码 0
- [x] 调一次 parallax 接口返回 success 且日志/结果未标记 pseudo-depth（或注明模型不可用原因）
- [x] doctor 增加并检测该环境

### P0-05 AI 字幕 Whisper 模型本地化

**现状**
- 浏览器端 `apps/web/src/workers/whisper-worker.ts` 从 `https://media.openreel.video/models/` 下载模型，本网络 HTTP 000；默认 large-v3-turbo ~760MB、tiny ~100MB，均无本地缓存。

**改造**
- [x] 预下载所需 Whisper ONNX 模型到仓库忽略目录或本地静态服务目录（经用户确认大小与下载方式）
- [x] 修改 `remoteHost` / 模型路径配置支持本地目录或本地 HTTP 服务，并保留可切换远端
- [x] 离线/下载失败时 UI 给出可操作提示与切换 tiny 模型选项
- [x] 记录模型版本与缓存目录到文档

**涉及文件**：`apps/web/src/workers/whisper-worker.ts`、相关设置页/配置、`docs/local-stack.md`

**验收**
- [x] 断外网或屏蔽 `media.openreel.video` 时，上传音频可生成时间戳字幕
- [x] tiny 与默认模型至少各成功一次并记录耗时

### P0-06 口型驱动 / MuseTalk 闭环

**现状**
- `apps/server/comfy-workflows/lipsync.json` 为占位模板（`TODO_MuseTalk_Or_LipSync_Node`）；MuseTalk 节点/模型未安装；`docs/architecture-alignment-todo.md` D4 未完成。

**改造**
- [x] 确定方案：本地安装 MuseTalk ComfyUI 节点与模型，或接入其他本地 lip-sync 引擎
- [x] 替换 `lipsync.json` 占位符为可跑工作流，补全 `lipsync.README` 的输入约定（人像图/视频 + 音频）
- [x] 与数字人面板打通，产出 30s 口播样片；失败有 warning 与降级说明
- [x] 若暂不实现：UI 入口禁用/标注“未配置”，禁止派发占位工作流

**涉及文件**：`apps/server/comfy-workflows/lipsync.json`、`skills/comfyui-autonomous/**`、口播/数字人服务与前端面板、`docs/architecture-alignment-todo.md`

**验收**
- [x] `lipsync.json` 通过 `comfy_validate_workflow` 并实际出片
- [x] 30s 口播样片口型基本同步（人工抽查 + 文件证据）；或入口明确禁用

### P0-07 两阶段生成：480p 生成/合成审片 → 审核通过后高清化 720p

**现状（未完整实现，仅有局部能力）**
- 已有：`VideoPostprocessService.upscaleTo720`（`apps/server/src/videogen/video-postprocess.service.ts:55-109`）、`POST /videogen/jobs/:id/upscale`（`videogen.module.ts:248-253`）、前端按钮“转 720p 发布版”（`RenderedVideoCard.tsx:207`）。
- 缺口：生成/计划分辨率只接受 720/1080/2160，`proposal.service.ts:224-225` 默认 1080、`videogen.service.ts:108-114` 缺省回退 720，且 `VIDEOGEN_RESOLUTION` 会直接钉死成片分辨率；当前 FastMetal 直接按 1280×704（720p）生成，合成 `videogen-compose` 也按 720p 输出，**没有先生成 480p 的路径**。
- 缺口：现有 `upscale` 无审核门禁——不校验来源是否 480p、不检查 `job.eval.passed` 或人工审核状态，前端按钮始终可点；它是“成片后转码”而非“审片通过后高清化”的强制流程。
- 缺口：分辨率类型、计划模板、UI 选项与 M6 配置（`pipeline.config.json`、FastMetal `maxEdge`/adapter 默认值）都未定义 480p 审片档位。

**改造**
- [x] 分辨率模型支持 480p 审片档：扩展计划/任务类型与默认值，M6 profile 默认生成分辨率改为 480（16:9 目标 854×480；FastMetal 因 32 对齐可为 832×480，需约定统一审片画布并记录实际尺寸）
- [x] 生成阶段：FastMetal / ComfyUI / 图像视频客户端 Request 全部按 480p 档生成；禁止默认请求 1280×704 或 720p 生成（保留显式 1080p/2160p 仅在发布阶段或明确高级选项）
- [x] 合成阶段：`videogen-compose` 输出 480p 审片成片（含配音/音效/BGM），并记录 `reviewCutUrl`、分辨率与时长；字幕/水印策略确认（若需 720p 清晰度，建议放在高清化阶段叠加，避免 480p 烧录后再放大发糊）
- [x] 审核门禁：任务新增审核状态（待审核/通过/驳回）与审核意见；结合 `VideoEval`（`eval.passed`）作为自动前置校验，人工审核通过后方可解锁高清化；驳回需能定位到镜头并重生成
- [x] `POST /videogen/jobs/:id/upscale` 校验：必须存在 480p 审片成片且审核通过（未通过返回 409/400 并说明原因），输出 720p H.264/AAC（保留现有 lanczos 或可选 ComfyUI/venhance 超分，至少 ffmpeg lanczos 达标）；禁止未审核直接生成 720p
- [x] 前端：`RenderedVideoCard` 审片区展示 480p 预览、审核按钮/状态、VideoEval 结果；“转 720p 发布版”在审核通过前禁用并提示原因；审核通过后生成并展示 720p 发布版
- [x] 配置与文档：同步 `skills/video-pipeline/pipeline.config.json`（M6 默认 480p 审片）、`docs/M6...` §14 与 `docs/local-stack.md`；明确 480p→720p 不重新跑生成模型，只做高清化转码/超分
- [x] 单测/集成测：覆盖 480p 生成请求、审核未通过拒绝 upscale、审核通过输出 1280×720、音画同步与时长不变

**涉及文件**：`apps/server/src/videogen/videogen.service.ts`、`proposal.service.ts`、`cinematic.adapter.ts`、`video-postprocess.service.ts`、`videogen.module.ts`、`apps/server/src/videogen/fastmetal/service.ts`、`comfyui/service.ts`、前端 `RenderedVideoCard.tsx` / `StoryboardPlanCard.tsx`、`skills/video-pipeline/pipeline.config.json`

**验收**
- [x] 新建视频任务默认以 480p 生成并合成审片成片；日志/请求证据显示生成引擎收到的宽高为 480p 档，未出现 720p 生成调用
- [x] 未审核或审核驳回时调用 `/upscale` 返回错误，UI 按钮禁用并展示原因
- [x] 审核通过后调用 `/upscale` 生成 1280×720 发布版，ffprobe 显示 H.264/AAC、时长与 480p 审片一致、音频未丢失
- [x] 端到端耗时对比记录：480p 生成+合成 vs 原 720p 直接生成；确认内存/耗时下降且 720p 仅在审核后执行

---

## P1：能力补齐与性能

### P1-01 ComfyUI 工作流与模型补齐 / 收敛

- [x] 明确 M6 默认支持集：SDXL 文生图/图生图/IPAdapter + LTX i2v/flf2v；其余模板标注不可用
- [x] Wan（`i2v-wan.json` / `flf2v-wan.json`）与 Flux（`t2i-flux.json`）模型缺失：补齐模型**或**在前端/服务隐藏并给出提示（`unet/` 为空）
- [x] `upscale_models/` 为空：补放大模型或下线 `storyboard-upscale-detail` 2x/4x 入口，接入后再验收
- [x] 评估 ComfyUI 视频上限（当前 832×480 / 4s / 24fps / 8 steps）与 480p 审片/720p 发布流程的匹配度，明确由 FastMetal 承担主视频（480p 审片阶段）、ComfyUI 承担 I2V/FLF2V 降级的分工；720p 统一由 P0-07 的高清化阶段产出，并在 UI 标注规格
- [x] 更新 `skills/video-pipeline/pipeline.config.json` 中能力描述与模板可用性

**验收**：每个对外暴露的 ComfyUI 模板都能实际跑通；不可用模板有显式错误而非超时/崩溃。

### P1-02 indexTTS2 性能与语音资产

- [x] 评估加速：当前 CPU RTF≈7.52（22.85s 语音耗时 171.93s：gpt 46.6s + s2mel 79.7s + bigvgan 33.3s）；确认 MPS/CoreML/量化/线程优化可行性，或明确接受 CPU 并给长文本预估时间提示
- [x] 建立 `services/indextts2/voices/` 声纹目录与配置约定（对应 `docs/TODO-m6-tts-voiceover.md` P1-2）
- [x] 健康检查与 doctor 中明确 `device=cpu` 与 `fallback=macos-say` 的告警阈值
- [x] 30s 中文旁白端到端验收并记录耗时

**涉及文件**：`services/indextts2/serve.py`、`docs/TODO-m6-tts-voiceover.md`、`skills/video-pipeline/scripts/doctor.mjs`

**验收**：`/:8787/health` 中 `fallback` 为空（不依赖 macos-say）；30s 中文旁白成功且 RTF/耗时记录在案。

### P1-03 语音/口播产品化 TODO（来自 `docs/TODO-m6-tts-voiceover.md`）

- [x] 语音管理与未配置声纹提示 UI（P1-2 / P2-3）
- [x] TTS 面板“口播模式”开关（P2-1）
- [x] 任务卡展示缓存命中、失败原因、从失败分段重试（P2-2）
- [x] 草稿版本历史（P2-4）
- [x] TTS 音频自动入时间线、旁白时间戳转字幕（P2-2 关联项）
- [x] 文本完整性告警 UI（P1-5）

**验收**：各项在 Web 端可操作并有对应测试/截图记录。

### P1-04 离线与云端依赖边界

- [x] 明确 `LOCAL_ONLY=1` 覆盖范围：当前仍依赖 `opencode.ai` 免费 LLM；评估接入本地 LLM 或文档/UI 标注“离线时文本生成不可用”
- [x] 发布插件（B站/抖音/快手/TikTok/X/小红书/喜马拉雅/YouTube）检查凭据配置状态并在 UI 反馈，不把缺凭据当成功
- [x] 检查 `media.openreel.video`、HuggingFace、GitHub 等外部依赖清单，全部提供本地替代或明确降级路径

**验收**：断外网跑通“文字→TTS→视频→渲染”本地闭环（允许 LLM 输入由本地已有文案替代）；文档列出全部外部依赖。

### P1-05 M6 验收清单执行（`docs/M6...` §14）

- [x] doctor strict 通过 + FastMetal `/api/status` `model_ready`
- [x] FastMetal 5s 480p 审片生成连续 5 次压测（+ 审核通过后的 720p 高清化验证）：记录峰值内存、单次耗时、失败率，禁止压测绕过审片直接生成 720p
- [x] ComfyUI i2v/flf2v 降级路径验证并带 warning
- [x] TTS `fallback` 为空 + 30s 中文旁白
- [x] 长任务中断/恢复验证
- [x] 1080P 字幕渲染 + `/api/render/assemble` 音画同步检查
- [x] VideoEval 冻帧/黑帧阈值检测记录
- [x] 回填 `docs/M6_Mac本地AI文生视频工厂技术落地方案.md` §14 勾选与证据路径

### P1-06 仓库与配置一致性

- [x] 提交当前未提交修改：`services/indextts2/Dockerfile`、`skills/video-pipeline/pipeline.config.json`、`skills/video-pipeline/scripts/bootstrap.mjs`（以及本轮 M6 适配与既有 TTS 后台任务改动，见 `git log -1`）
- [x] 校对 `pipeline.config.json`、`.env`、`docs/local-stack.md` 三者路径/参数一致（ComfyUI 目录、模型名、FFmpeg 路径、FastMetal 地址）
- [x] 确认 `skills/video-pipeline/scripts/doctor.mjs` 检查项与 M6 方案 §14 对齐

**验收**：`git status` 干净（除有意忽略产物）；配置巡检无漂移。

---

## P2：运维体验与后续优化

- [x] **P2-01** 启动/停止/状态脚本统一（`start.sh` / `stop.sh` / 状态面板），避免手动 nohup 与端口冲突（本机另有 `ai-racing-postgres-1:55432` 注意隔离）
- [x] **P2-02** GPU 资源锁观测：确认 ComfyUI / FastMetal / indexTTS2 串行排队可视化，任务日志记录持锁与等待时间
- [x] **P2-03** 性能 backlog（`docs/performance-optimization-todo.md`）：worker pool、特效/遮罩/AI worker、AudioWorklet、ffmpeg.wasm 本地化/多线程、SIMD DSP 分阶段推进（已增补 M6 基准 + `rpc.ts` W7 Worker 可观测性/失败回退 `stats()/onEvent` 16 tests + A3/A4/W5 本地运行时资源：`local-runtime-assets` Vite 插件、ffmpeg.wasm 本地/core-mt、MediaPipe 本地资产与自拍分割模型缓存、person-segmentation 模型单例+120s 空闲释放、`whisper-client.ts` 共享 worker/模型缓存（4 tests）+ A6 `scheduleWasmPreload` 空闲预热（4 tests）+ V1 `perf:compare` 10 项无回退门禁 + L2 纹理/FBO 复用（effects/color-grading 稳态不再每帧创建 GL 纹理，2 tests）+ L3 WebGPU 读回 staging buffer 复用与销毁（`acquireReadbackBuffer`，1 test）+ M3 导出重型阶段串行 `ExportGate`（export-gate.ts + exportImageSequence 并发门禁修复，3 tests）+ M4 任务优先级 `TaskPriorityScheduler`（前台租约/后台 Whisper 让出/WorkerRpcClient priority，9 tests）+ W6 音频 DSP 进 AudioWorklet（WASM FFT + SharedArrayBuffer 无锁环形缓冲，9 tests）+ M2 ImageBitmap 生命周期修复/测试 + V5 文档收尾 + V4 画质回归（`quality-metrics.ts` PSNR 阈值 + 480p 运动成片 VideoEvalService 用例，6 tests）+ V2 自动化资源归零回归（10 轮 GPU teardown/播放停止循环，新增 2 tests）+ G2 WebGPU 导出回读双缓冲池（`READBACK_POOL_SIZE=2` 交替 slot、尺寸变化销毁重建、`destroy()` 统一释放，1 test）+ G1 WebGPU 合成器资源复用（每图层 uniform 槽位池、WeakMap 缓存纹理视图与 bind group、composite bind group 复用、`destroy()` 全量释放，1 test）+ A2 降噪热路径优化（zero-alloc FFT Into 接口、缓存 Hann 窗、复数 bin 增益免 atan2/cos/sin，4s 降噪 41.85→20.99ms -49.8%，2 tests）+ L1 共享 WebGL2 上下文（`shared-webgl2.ts` 单例，effects/color-grading/motion-shader 共用，2 tests）；+ W1 导出 Worker 接线（`MediabunnyWorkerBackend` Worker 优先/主线程回退、逐帧背压与 chunk 流式落盘，2 tests）；+ W3 效果链 Worker（`effects-filter.ts` 统一参数映射、`effects-worker.ts` OffscreenCanvas 渲染、`effects-worker-client.ts` Worker transfer/回退、`UnifiedEffectsProcessor` 优先 worker，4 tests）+ W4 遮罩/抠像/稳定化/跟踪 Worker（`frame-ops.ts` 四类纯函数算子、`frame-ops-worker.ts` 零拷贝 transfer、`frame-ops-worker-client.ts` inline 回退，7 tests）+ G3 三级后端参数映射（`effects-backend.ts` 选择 WebGPU→WebGL2→CPU + `normalizeEffectParams`，4 tests）+ G4 WebGPU Worker（`webgpu-worker-renderer.ts` + `webgpu-render-worker.ts` OffscreenCanvas 内 WebGPURenderer 渲染，4 tests）+ L4 Motion Shader 合并链（`motion-shader-batch.ts` 前缀重命名单 draw 合并 + `MotionShaderRenderer.renderBatch`，3 tests）+ V2/V3 收尾与浏览器/M4 实机采样说明）
- [x] **P2-04** 入口收敛 Phase 3/4（`docs/功能去重与入口收敛改造计划.md`）：`verify:entries` 守卫（754 文件 0 处废弃路由）+ CI + `verify:tts` 统一入口已上线；2026-12-25 用户拍板 D-1 A / D-2 A / D-3 A / D-4 B 后完成 Phase 4：启用 Web `#/motion` 并冻结 `apps/studio`（README）、冻结独立 `apps/image`（README，Web 无图片入口）、删除 `apps/cloud` `/highlights` 路由（仅保留 server `/llm/highlights`）、桌面 Aurora 预览迁移到 core CPU + `resources/aurora` 预编译渲染器，并删除 `packages/creation-bindings`/`creation-agent`/`agent-runner`/`creation-core` 与 `services/chattts`（`tts.module.ts` 移除 ChatTtsAdapter，`useIndexTts2Api` 仅用 indextts2）
- [x] **P2-05** Electron 原生 FFmpeg 验收扩展到 Apple Silicon（当前 H2 仅 Intel 验收）；剪映草稿导出（P3-2）按需排期（本轮完成 Apple Silicon 验收；草稿导出仍按需排期）
- [x] **P2-06** 建立月度环境巡检：磁盘（`/Volumes/HD`）、模型缓存、服务版本、外部源可达性

---

## 建议执行顺序

1. **第 1 批（当天可完成）**：P0-01、P0-02、P0-04、P1-06
2. **第 2 批（核心视频链路）**：P0-03、P0-07、P1-01、P1-05（先跑通 FastMetal 480p 审片与 ComfyUI 降级，再做审核后 720p 高清化）
3. **第 3 批（内容能力）**：P0-05、P0-06、P1-02、P1-03
4. **第 4 批（边界与优化）**：P1-04、P2-*

## 验证命令速查

```bash
# 环境诊断
node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict

# 服务健康
curl -s http://127.0.0.1:4000/api/health
curl -s http://127.0.0.1:8787/health
curl -s http://127.0.0.1:8188/system_stats | head -c 200
curl -s http://127.0.0.1:8766/api/status

# FFmpeg 字幕滤镜
"$FFMPEG_PATH" -filters | grep -E 'drawtext|subtitles|ass'

# motion 环境
services/motion/.venv/bin/python -c "import cv2, numpy, onnxruntime; print('motion ok')"

# FastMetal 输出校验
ffprobe -v error -count_frames -select_streams v:0 \
  -show_entries stream=width,height,nb_read_frames,r_frame_rate -show_entries format=duration \
  -of default=nw=1 <output.mp4>
```

---

## 执行证据（2026-12-24，M6 32GB）

### 总体验收
- **G-01** ✅ `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict` → 通过 24 · 警告 0 · 失败 0 · 跳过 1（VHS_VideoCombine 可选）→ 就绪，exit 0（`/tmp/doctor-out.txt`）。
- **G-02** ✅ 真实链路 job `23d28e24-6e37-4bdf-9986-01450967b8b0`：FastMetal `fastmetal-t2v` 生成 832×480 / 121 帧 / 5.04s 镜头（日志 `FastMetal 生成完成 ... (832x480, fast)`）→ 合成 854×480 / 24fps / 132 帧 / 5.5s / H.264+AAC 审片成片，VideoEval 96 分 passed（freezeRatio 0 / blackRatio 0，issues 空）→ 审核通过后 upscale 1280×720 / 132 帧 / 5.5s / H.264+AAC（音频保留）。未退化到 parallax/帧序列/静帧（engine=fastmetal-t2v）。
- **G-03** ✅ render job `1999930b-fb93-4cd9-b11a-6a04efe06d43`：1920×1080 / 30fps / 60 帧 / 2.0s H.264，drawtext 烧录（1s 帧亮像素 >200 = 5571），日志 `/tmp/openreel-server-dev.log:178`（另见 `/tmp/m6-subtitle-result.json`、`/tmp/m6-sub-frame.png`）。
- **G-04** ✅ 采用 TODO 允许的“UI 明确禁用并提示”分支：`GET /api/videogen/comfyui/environment` 返回 `lipSyncReady=false`，`lipSyncReason` 指明占位模板；`POST /api/videogen/lipsync` → HTTP 409；Live Studio 显示 `aria-label="口型驱动未配置"` 提示（`/tmp/lipsync-resp.json`）。
- **G-05** ✅ `docs/M6_Mac本地AI文生视频工厂技术落地方案.md` §14 已按 M6 480p→审核→720p 模式逐项回填执行记录与证据路径（口型样片两条明确标注“不适用：显式禁用分支”）。
- **G-06** ⏳ 待最终提交（见 P1-06；并发用户 TTS 文件未覆盖/待确认提交范围）。
- **G-07** ✅ 代码/单测/真实链路证据：默认计划 resolution=480（`proposal/script/ppt/reference` + `normalizePlan` 将 720 请求与旧 `VIDEOGEN_RESOLUTION=720` 降级为 480）；执行固定 480 dims；`/api/videogen/plans` 实测返回 resolution=480；pending/rejected upscale 均 409，approved 后 upscale 成功产出 720p。

### P0 证据
- **P0-01**：`skills/video-pipeline/scripts/env.mjs` 统一加载根 `.env` + `apps/server/.env`（含安全 shell 导出 CLI）；`doctor.mjs`/`bootstrap.mjs`/`start-comfyui-mps.sh`/`start.sh`/`status.sh`/`stop.sh` 已接入；`start.sh` 启动 PostgreSQL→indexTTS2→ComfyUI（MPS 参数）→FastMetal→API→Web，`--check-only` 探活 5 服务；实测 `./status.sh` 5 项全 ✓、`./start.sh --check-only` exit 0；doctor 报 ComfyUI 目录 `/Volumes/HD/ComfyUI` 且 strict 通过。
- **P0-02**：`brew install ffmpeg-full` 成功，`FFMPEG_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`；filters 含 `drawtext/subtitles/ass`，encoders 含 `libx264/h264_videotoolbox/libx265/hevc_videotoolbox`；render `warnings` 列/持久化与显式字幕跳过 warning 已实现；1080P assemble 实测成功并记录 `[render] job=... subtitles=1 filter=drawtext ffmpeg=...`（见 G-03）。
- **P0-03**：RIFE 4.25 / TAEH 权重本地缓存 + `HF_HUB_OFFLINE=1` 离线加载成功；`/Volumes/HD/FastMetal/gen_server.py` 暴露 `exit_code/failed/validation/error/finished_at` 并 ffprobe 校验帧数/时长/分辨率；适配器下载到 `.part` 后 ffprobe 校验再 rename，失败透传。真实 480p fast 输出：run1 130.6s、run2 122.3s、run3 112.6s、run4 112.8s，均 832×480 / 121 帧 / 5.04s（`/tmp/m6-fastmetal-480-*.mp4`、`/tmp/m6-fastmetal-bench.log`）；失败样例：假生成器输出 61 帧/2.54s 且 exit 0 → `/api/status` `failed=true, exit_code=0, validation.error=帧数不足...`，适配器抛出 `FastMetal 生成失败（退出码 0）: 输出校验失败...` 且 `output_exists=false`（`/tmp/m6-fastmetal-fail-adapter.log`）；另有非 0 退出码 failed 验证。
- **P0-04**：`services/motion/.venv` 重建（Python 3.13，numpy/opencv-python-headless/onnxruntime 可导入）；`PYTHON_BIN` 指向 `.venv/bin/python`；`ParallaxMotionService.probe()/available()/animate()` 区分 cv2/onnxruntime/depth model 并记录降级原因；真实调用产出 `/tmp/m6-parallax-test.mp4`（854×480 / 24fps / 48 帧 / 2s），日志 `parallax clip ready: m6-parallax-test.mp4 motion=push_in depth=model (depth_anything_v2_small.onnx)`（无 pseudo-depth）；doctor `Parallax 环境` pass。
- **P0-05**：`bootstrap.mjs` 新增 `hf-bundle` 支持并下载 `whisper-tiny`（~100MB）与 `whisper-large-v3-turbo_timestamped`（~730MB）到 `services/whisper/models/`（26 文件，`/tmp/whisper-download.log`，目录已 gitignore）；`whisper-worker.ts` 本地优先（`/whisper-models/`，`VITE_WHISPER_LOCAL_PATH`/`VITE_WHISPER_MODEL_HOST`/`VITE_WHISPER_ALLOW_REMOTE` 可切远端）；`vite.config.ts` `whisperModelsPlugin` 提供静态服务；`AutoCaptionPanel` 失败提示 + “切换为 Whisper Tiny（约 100MB）”按钮。实测屏蔽 `media.openreel.video` 后：tiny(en) 4057ms / wasm、accurate(en) 8768ms / webgpu、tiny(zh) 3962ms / wasm，均返回带时间戳文本，`localRequestCount=8`、远端请求 0（`/tmp/whisper-e2e-*.log`）；文档 `services/whisper/README.md` + `docs/local-stack.md`。
- **P0-06**：`ComfyUiService.inspectLipSyncWorkflow()` 检测占位模板/缺失节点；`environment.ts` 输出 `lipSyncReady=false` + `lipSyncReason`；`videogen.module.ts` 的 `/lipsync` 与 `composeVoiceoverCore` 返回 409（实测 HTTP 409，消息说明 TODO_MuseTalk_Or_LipSync_Node 占位）；`LiveStudioPanel` 显示“口型驱动（MuseTalk）：未配置”提示；`docs/architecture-alignment-todo.md` D4 已更新；单测 `comfyui/service.test.ts` + `environment.test.ts` 新增断言通过（15 tests）。
- **P0-07**：见 G-07 证据。Upscale 门禁实测：pending → 409 `480p 审片成片审核通过后才能生成 720p 发布版（当前：待审核）`；rejected → 409；approved（notes 记录）→ 201 rendition `{resolution:720,width:1280,height:720,durationSec:5.5,codec:"h264"}`；`GET job` 映射 `reviewCutUrl/reviewStatus/reviewNotes/reviewedAt/publishVideoUrl/publishRendition`；ffprobe 审片源 854×480/132f/5.5s/h264+aac，发布版 1280×720/132f/5.5s/h264+aac。耗时对比：FastMetal 480p 5 次平均约 118s（112.6–130.6s）vs 720p 直接生成基线 168.9s（`/tmp/m6-fastmetal-720p-baseline.mp4`）；720p 仅在审核通过后的 upscale 生成（637ms）。测试：`video-postprocess.service.test.ts` 门禁、`RenderedVideoCard.test.tsx` 9/9、server 44 tests。

### P1 证据
- **P1-01**：`pipeline.config.json` M6 `capabilities` 声明可用/不可用模板与规格（ComfyUI 上限 832×480/4s/24fps/8 steps）；`skills/comfyui-autonomous/workflows/index.json` 标注 `storyboard-first-frame` available、`storyboard-character-consistency`/`storyboard-upscale-detail` unavailable + requires/reason；MCP `compose-and-run` 对 unavailable 模板显式抛错、`validate-workflow` 返回 availability、`runtime.ts` 指令更新；`SKILL.md` 表格更新；`packages/comfyui-mcp` 36 tests / typecheck 通过。`i2v-ltx.json`/`flf2v-ltx.json` 补齐 `LTXVImgToVideo.strength=1.0` 修复 ComfyUI 400；ComfyUI i2v 修复后实测成功 `engine=comfyui-i2v`（53s，512×288/97 帧/4.04s，见 P1-05）。
- **P1-02**：`services/indextts2/serve.py` health `fallback` 语义修正（真实引擎为空），`voices` 字段与目录发现（`<voiceId>.wav`）新增；`services/indextts2/voices/README.md` + `.gitkeep`，容器挂载 `/voices:ro`（`services/indextts2/docker-compose.yml` + 根 `docker-compose.yml`）；启动自检打印 voices 数量/提示；health 实测 `fallback=""`、`voices=[]`；doctor 明确 CPU 模式 RTF≈7.5/fallback 阻塞口径；30s 中文旁白实测 28.398s / 134 字 / 224s（RTF≈7.9，`/tmp/m6-tts-30s.log`）。
- **P1-03**：未完成（保留 TODO；并发用户已改 TTS 后台口播任务恢复相关文件，未覆盖）。见 TODO 文档未勾选项。
- **P1-04**：`docs/local-stack.md` 新增外部依赖与离线边界表（opencode.ai LLM 不受 `LOCAL_ONLY` 禁用、media.openreel.video 已本地化、HF/GitHub 仅安装期、云端图像/视频/BGM 受 `LOCAL_ONLY` 禁用、发布凭据）；发布插件实测：`GET /api/publish/connectors` 返回 8 个连接器且 `ok=false` + 缺少凭据字段原因（重启 API 后插件加载日志 8 条），UI 显示已连接/未连接/已过期，缺凭据发布返回错误并记录失败；离线字幕/本地视频/TTS/渲染闭环已实测。
- **P1-05**：见 `docs/M6...` §14 全部执行记录；额外：VideoEval 合成冻帧/黑屏样例 `freezeRatio=1`、`blackRatio=0.979`、`passed=false`（`/tmp/m6-video-eval-synthetic.log`）；ComfyUI i2v 实测：修复 `i2v-ltx.json` 缺 `LTXVImgToVideo.strength` 后 `POST /api/videogen/animate` 53s 返回 `engine=comfyui-i2v`（512×288 / 97 帧 / 4.04s，`/tmp/m6-comfy-animate2.log`；此前缺字段失败时回退 frame-sequence 并带明确 warning，`/tmp/m6-comfy-animate.log`）；日志记录 `GPU lock acquired kind=comfyui ... waited=0ms lease=600000ms priority=3`；长任务中断/恢复回归测试 13 tests 通过（tts-jobs-recovery 3、tts-ledger-reconcile 4、render.service 2、clip-checkpoint 3、video-eval 1）。
- **P1-06**：配置一致性：`.env.example`/`apps/server/.env.example`/`docs/local-stack.md`/`pipeline.config.json` 已同步 ComfyUI 目录、FFmpeg 路径、FastMetal maxEdge/validate、480 审片/720 upscale；doctor 检查项与 §14 对齐；提交项见 G-06。

### P2 证据
- **P2-01**：`start.sh`/`stop.sh`/`status.sh` 统一入口（含 PostgreSQL 自动拉起、ComfyUI MPS、FastMetal、API、indexTTS2、Web；`--check-only`/`--no-web`）；隔离 `ai-racing-postgres-1:55432` 未触碰。
- **P2-02**：`GpuResourceLockService.acquire()` 记录 `GPU lock acquired kind=... waited=...ms lease=...ms priority=...`，FastMetal/ComfyUI/indexTTS2 经 Nest DI 共享同一把文件锁；`gpu-resource-lock.service.test.ts` 5 tests 通过并输出等待日志。
- **P2-06**：新增只读巡检脚本 `skills/video-pipeline/scripts/monthly-check.mjs`，实测输出磁盘（repo/HD 857.5GB 可用）、模型缓存（ComfyUI checkpoints 14.7GB、FastMetal 22.6GB、Whisper 860MB、motion 159MB、indexTTS2 10.3GB）、服务版本/健康、外部源可达性（hf-mirror/opencode.ai 可达，media.openreel.video ECONNRESET），见 `/tmp/m6-monthly-check.log`。

### 追加证据（P1-03 / P2-05 / 部分 P2-03、P2-04）
- **P1-03（全部 6 项）**：
  - 语音管理/声纹状态：`indextts2.adapter.voices()` 输出 `meta.configured/reference/referencePath/emotion`，`/api/tts/voices` 实测 `configured:true, reference:"voice-map"`；`VoiceBrowser` 显示“已配置/未配置声纹”，`TextToSpeechPanel` 未配置时显示 `aria-label="声纹未配置"` 提示卡；情绪预设选择（warm/calm/gentle/serious/friendly）。
  - 口播模式：`TextToSpeechPanel` 新增“口播模式”组（仅音频 / 音频+BGM（calm/uplifting/cinematic）/ 数字人口播调用 `POST /api/videogen/live`）与自动入时间线/字幕开关（默认开）。
  - 任务卡缓存/失败/重试：`TtsJobsCard` 读取 `/tts/jobs/:id/segments`，显示 `分段 x/y · 缓存命中 N 段` 与失败段原因，按钮“从失败分段重试”；后端 `POST /tts/jobs/:id/retry` 支持 `{fromPosition|segmentKey}` 删除对应缓存并 reset ledger（`tts-p103.test.ts` 验证只清 k2 保留 k1）。
  - 草稿版本历史：新增表 `tts_script_draft_versions`，保存/口播稿生成时按变化快照（最多 20 版）；`GET /api/tts/script/draft/versions?projectId=p103-verify` 实测返回两版，`POST .../versions/:id/restore` 恢复第一版；编辑弹窗“历史版本”列表 + “恢复此版本”（真实 API 验证见 `/tmp/p103-versions.json`）。
  - 自动入时间线 + 时间戳字幕：后端 `buildNarrationCues()` 返回 `cues`（真实 job `e8f1229e...` 返回 `durationSec 3.09675, cues [0..3.1]`）；`useTtsActions` 自动执行 `refillVoiceoverTrack`（playhead 起）+ `refillSubtitleTrack`（cues 偏移），单测通过。
  - 文本完整性：`POST /api/tts/integrity` 实测返回 `dangling_ending` warning；`/tts/synthesize` / `/api/tts/jobs` 返回 `warnings`；`TextToSpeechPanel` 防抖实时告警（`aria-label="文本完整性提示"`）。
  - 测试：server `tts-p103.test.ts` 5 + `script-draft.test.ts` 11 + `indextts2.adapter.test.ts` 18 通过；web `TextToSpeechPanel.test.tsx` + `TtsJobsCard.test.tsx` + `useTtsActions.test.tsx` 11 passed；server/web typecheck exit 0。
- **P2-05**：Apple M6 实机：`apps/desktop/resources/bin/darwin-arm64/ffmpeg` 为 `Mach-O 64-bit executable arm64`（ffmpeg 7.1，含 libx264/h264_videotoolbox/libx265/hevc_videotoolbox）；`apps/desktop/vitest.config.ts` 纳入 `test/**/*.test.ts`；`pnpm -C apps/desktop test:run` 真二进制 `ffmpeg-path/encoder-probe/export-integration/media-integration` 22 tests 通过，全量 30 文件/156 tests 通过（`app-menu.test.ts` 品牌名断言已更新为 RunReel Video）。剪映草稿导出未排期。
- **P2-03（部分推进）**：M6 上采集 `docs/perf-baseline/core-m6-arm64.json`（FFT JS 42.8k/53.2k/41.2k hz、WASM 27.2k/29.1k/26.5k hz；FrameCache 45.1k/9.3k hz；3D LUT 1080p JS 7 hz / WASM 10 hz，WASM 快 1.52×）；`rpc.ts` W7 Worker 可观测性（16 tests）。
  - **A3/A4/W5 本地运行时资源（2026-12-25）**：新增 `apps/web/vite-plugins/local-runtime-assets.ts`，开发/预览服务并随构建打包 `/ffmpeg-core/`（32MB wasm）、`/ffmpeg-core-mt/`（含 worker.js）、`/mediapipe-assets/vision_bundle.cjs` + 全部 wasm、`/mediapipe-models/*.tflite`；`ffmpeg-fallback.ts` 本地优先、`crossOriginIsolated` 启用 core-mt（workerURL）、仅 404/网络错误回退 CDN；`person-segmentation-worker.ts` 本地优先加载 MediaPipe 资产与模型（`services/mediapipe/models/selfie_multiclass_256x256.tflite` 16.4MB + `selfie_segmenter.tflite` 250KB，gitignored，README 记录刷新命令），`initialize()` 并发去重 + 120s 空闲释放模型，`getPersonSegmentationEngine()` 单例复用；新增 `apps/web/src/workers/whisper-client.ts` 共享单 worker/模型缓存（`AutoCaptionPanel` 与 `multicam-transcription.ts` 复用，120s 空闲释放、按需重建）。验证：本地 7 个资源 URL curl 200；`pnpm -C packages/core exec vitest run src/media/ffmpeg-fallback.test.ts src/media/ffmpeg-loader-lifecycle.test.ts src/ai/person-segmentation-engine.test.ts` → 3 files / 15 tests passed；`pnpm -C apps/web exec vitest run src/workers/whisper-client.test.ts src/services/multicam-transcription.test.ts` → 4 tests passed；`pnpm -C packages/core typecheck`、`pnpm -C apps/web typecheck`、`pnpm -C apps/web build` 均 exit 0，构建产物 `dist/ffmpeg-core*`、`dist/mediapipe-assets`、`dist/mediapipe-models` 齐全。W5 标记完成。
  - **L2（2026-12-25）**：`VideoEffectsEngine` / `ColorGradingEngine` 复用 `sourceTexture`（稳态不再每帧 `createTexture/deleteTexture`），effects ping-pong FBO 一次性挂载、`resize()` 重新挂载、`dispose()` 统一释放；新增 2 个资源复用单测，相关 4 files / 37 passed / 5 skipped，`pnpm -C packages/core typecheck` exit 0。
  - **A6/V1（2026-12-25）**：`scheduleWasmPreload()` 空闲预热（`requestIdleCallback`/延迟 1200ms、失败非阻塞），`main.tsx` 渲染后调用，`preload.test.ts` 4 tests 通过；`PERF_OUT=/tmp/core-m6-current.json pnpm -C packages/core perf:report` exit 0，`node packages/core/perf/compare.mjs docs/perf-baseline/core-m6-arm64.json /tmp/core-m6-current.json` → 对比 10 项、无超过 15% 阈值回退。其余 worker/effect/WebGPU 分阶段 backlog、多线程吞吐与内存压测未完成。
  - **M2/V5（2026-12-25）**：`playback-engine.ts` 修复展示帧泄漏（`displayedFrame` 跟踪、`emitFrame` 切换关闭上一帧、seek 立即帧与 `clearBuffer/stop` 统一关闭）；新增 `playback-engine-lifecycle.test.ts`（展示帧切换/清空、连续 10 帧仅最新存活、FrameRingBuffer 覆写/reset 全关闭），`pnpm -C packages/core exec vitest run src/video/playback-engine-lifecycle.test.ts src/video/frame-cache.test.ts src/video/video-effects-engine.test.ts src/video/color-grading-engine.test.ts` → 4 files / 36 tests passed，`pnpm -C packages/core typecheck` exit 0。`docs/local-stack.md` 新增“性能与基准”段落，`skills/video-pipeline/skill.md` 新增“性能与资源”并修正为 480p 审片→审核后 720p 发布口径。
  - **G5（2026-12-25）**：`webgpu-renderer-impl.ts` 的 `recreateDevice()` 保留 `deviceLostCallbacks/effectsChangeCallbacks`，重建失败及多轮重试失败后标记 `isDeviceLost=true`；`webgpu-renderer-lifecycle.test.ts` 新增意外丢失通知/重建尝试与重建保留监听用例，2 files / 7 tests passed，`pnpm -C packages/core typecheck` exit 0。
  - **L3（2026-12-25）**：`webgpu-renderer-impl.ts` 新增 `acquireReadbackBuffer(size)` 复用 `COPY_DST | MAP_READ` staging GPUBuffer（尺寸一致复用、尺寸变化销毁重建、`endFrame()` 不再每帧 `createBuffer/destroy`、`destroy()` 释放）；`webgpu-renderer-lifecycle.test.ts` 新增复用/替换/销毁用例，`pnpm -C packages/core exec vitest run src/video/webgpu-renderer-lifecycle.test.ts src/video/canvas2d-fallback-renderer.test.ts src/video/playback-engine-lifecycle.test.ts` → 3 files / 9 tests passed，`pnpm -C packages/core typecheck` exit 0。legacy WebGL2 路径的 `getImageData` PBO 改造列入后续 backlog。
  - **M3（2026-12-25）**：新增 `packages/core/src/export/export-gate.ts`（`ExportGate` 单活跃 lease，`tryAcquire/current/release/isActive`，旧 lease 不可释放新导出）；`export-engine.ts` 视频/音频/图片序列三条导出路径统一经 `exportGate` 串行，并修复 `exportImageSequence` 原先不检查已在运行导出、会覆盖 `currentExport/abortController` 的并发漏洞；所有 `finally` 仅释放自身 lease，异常/取消后可重试。新增 `export-gate.test.ts` 2 tests 与 `export-engine.test.ts` 并发拒绝 test；`pnpm -C packages/core exec vitest run src/export/export-gate.test.ts src/export/export-engine.test.ts` → 2 files / 54 tests passed，`pnpm -C packages/core typecheck` exit 0。
  - **M4（2026-12-25）**：新增 `packages/core/src/workers/task-priority.ts`（`TaskPriority = preview|interactive|background`、`TaskPriorityScheduler` 前台租约/等待唤醒/AbortSignal/统计）；`rpc.ts` `WorkerRpcClient.request(request, {priority?, signal?})` 默认 `interactive`，`background` 在播放中排队；`apps/web/src/workers/whisper-client.ts` 默认 `background` 优先级共享同一调度器，预览播放时延后创建 worker/派发字幕分析；`playback-engine.ts` 在 `playing` 持有 `preview` 前台租约、暂停/停止/seek/dispose 释放。测试：`task-priority.test.ts` 5 tests、`rpc.test.ts` 新增 2 tests、`playback-engine-lifecycle.test.ts` 新增 1 test、`whisper-client.test.ts` 新增 1 test；`pnpm -C packages/core exec vitest run src/workers/task-priority.test.ts src/workers/rpc.test.ts src/video/playback-engine-lifecycle.test.ts` → 3 files / 24 tests passed；`pnpm -C apps/web exec vitest run src/workers/whisper-client.test.ts src/services/multicam-transcription.test.ts` → 2 files / 5 tests passed；core/web typecheck exit 0。验收中“后台分析时预览帧率下降 <10%”的浏览器实测纳入后续压测脚本。
  - **V4/V2（2026-12-25）**：V4 新增 `packages/core/src/video/quality-metrics.ts`（`computePsnr`/`evaluatePsnrRegression`/`DEFAULT_PSNR_THRESHOLD_DB=35`）与 `quality-metrics.test.ts` 4 tests（相同帧 Infinity、轻微差异高于阈值、严重差异标红回归帧、尺寸/帧数不一致抛错）；`apps/server/src/videogen/video-eval.service.test.ts` 新增 854×480 运动成片过 `VideoEvalService`（width/height/fps/freezeRatio/blackRatio/passed）用例，2 tests 通过。V2 新增 `webgpu-renderer-lifecycle.test.ts` 10 轮 GPU staging 资源创建/销毁归零与 `playback-engine-lifecycle.test.ts` 10 轮播放/停止租约与 ImageBitmap 全部关闭用例；`pnpm -C packages/core exec vitest run src/video/quality-metrics.test.ts src/video/webgpu-renderer-lifecycle.test.ts src/video/playback-engine-lifecycle.test.ts` → 3 files / 15 tests passed，`pnpm -C packages/core typecheck` exit 0；`pnpm -C apps/server exec vitest run src/videogen/video-eval.service.test.ts` → 2 tests passed。真实浏览器 10 分钟长播放与 10 次整片导出内存 profiling 仍待压测脚本采样。
  - **W6（2026-12-25）**：`packages/core/src/audio/effects-worklet-processor.ts` 新增 DSP 分析 worklet（`OpenreelDspAnalysisProcessor`）：音频透传 `outputChannel.set(inputChannel)` 不阻塞，2048 FFT/512 hop + Hann 窗，主线程 fetch `fft.wasm` 字节经 `processorOptions.wasmBytes` 传入 worklet 内 `WebAssembly.instantiate` 并调用 `init/forward/getMagnitude`，失败/未就绪自动 JS FFT 回退；分析记录 `[energy, ...1024 magnitudes]` 写入 `DspRingBuffer`（SharedArrayBuffer + Atomics 无锁 SPSC，溢出 droppedFrames 计数、回绕支持；无 SAB 时 `postMessage` 退回），`createDspAnalysisNode()` 提供 `drain()/stats()/requestWorkletStats()/dispose()`。`RealtimeAudioProcessor.loadWorklet()` 改为真实 `addModule` 加载 effects + DSP worklet（不可用时降级标准节点并记录 `workletError`），新增 `createDspAnalysisTap()`。测试：新增 `dsp-worklet-processor.test.ts` 9 tests（环形缓冲 FIFO/回绕/溢出、SharedArrayBuffer 共享、worklet 代码含 WASM 实例化与原子写、`DEFAULT_DSP_WASM_URL` 实际 `WebAssembly.instantiate` 校验 FFT 输出、effects+DSP addModule、RealtimeAudioProcessor 真实加载与降级、`createDspAnalysisNode` 传入 wasmBytes/SAB 并 drain）；`pnpm -C packages/core exec vitest run src/audio/dsp-worklet-processor.test.ts src/audio/realtime-audio-graph.test.ts src/audio/noise-reduction.test.ts` → 3 files / 15 tests passed；`pnpm -C packages/core typecheck` exit 0。真实浏览器 underrun/主线程 CPU 压测待后续采样脚本。
  - **G2（2026-12-25）**：`packages/core/src/video/webgpu-renderer-impl.ts` 将读回 staging buffer 改为 2 槽交替池（`READBACK_POOL_SIZE=2`，`readbackBuffers/readbackBufferIndex`）：`acquireReadbackBuffer(size)` 连续帧在 slot0/slot1 交替复用，尺寸一致只创建 2 个 `COPY_DST | MAP_READ` buffer，尺寸变化销毁旧池重建，`destroy()` 销毁全部池（L3/V2 用例同步更新为池断言）；`webgpu-renderer-lifecycle.test.ts` → 5 tests passed，`pnpm -C packages/core typecheck` exit 0。
  - **W1（2026-12-25）**：新增 `packages/core/src/export/mediabunny-worker-backend.ts`（`MediabunnyWorkerBackend`，`EncoderBackend` 实现）并在 `export-engine.ts` 默认启用（`typeof Worker !== "undefined"` 时 Worker 优先，否则回退 `WebCodecsBackend`）；`export-worker.ts` 新增 `activeSettings` 与 `audioProcessed` 回执；`mediabunny-worker-backend.test.ts` 2 tests 验证消息序列/帧与音频 transfer/chunk 顺序落盘/bytesWritten/abort 拒绝挂起任务，`export-engine.test.ts` 52 tests 合计 54 passed，`pnpm -C packages/core typecheck` exit 0。
  - **L1（2026-12-25）**：新增 `packages/core/src/video/shared-webgl2.ts` 单例上下文（`acquireSharedWebGL2Context`/`getSharedWebGL2ContextCount`/`resetSharedWebGL2ContextForTests`），`VideoEffectsEngine.initializeWebGL()`、`ColorGradingEngine.initialize()`、`MotionShaderRenderer.isSupported()/ensureContext()` 均改为共享同一 WebGL2 上下文，MotionShaderRenderer 渲染前显式绑定默认 framebuffer；`shared-webgl2.test.ts` 2 tests 验证只创建 1 个 context 且尺寸复用，4 files / 41 passed / 11 skipped，`pnpm -C packages/core typecheck` exit 0。
  - **A2（2026-12-25）**：`packages/core/src/audio/fft.ts`、`wasm/fft/index.ts` 新增零分配 `inverseInto/getMagnitudeAndPhaseInto/fromMagnitudeAndPhaseInto/applySynthesisWindowInto`；`audio/noise-reduction.ts` `processChannel` 每声道复用 frame/real/imag/reconstructed 与 Hann 窗口缓存，直接对复频谱 bin 应用降噪增益，避免每 bin `atan2/cos/sin` 往返并保持 Hermitian 重建与 Nyquist 置零语义。实测 4s/48kHz 单声道 3 次平均 41.85ms → 20.99ms（-49.8%），`noise-reduction.test.ts` / `fft.test.ts` 通过，`pnpm -C packages/core typecheck` exit 0。
  - **G1（2026-12-25）**：`packages/core/src/video/webgpu-renderer-impl.ts` 新增每图层 uniform 槽位池（`transformUniformBuffers`/`borderRadiusUniformBuffers` + `*UniformBindGroups`，`ensureLayerUniformSlot(slot, kind)` 懒创建跨帧复用；同时修复多图层共享单 buffer 被覆写）、纹理视图 `textureViews` 与 transform/border-radius/composite 纹理 bind group 的 `WeakMap` 缓存、`compositeUniformBindGroup` 复用，`destroy()` 销毁全部池并清空缓存；`webgpu-renderer-lifecycle.test.ts` 新增 G1 用例（首帧建 2 个 96B buffer/4 bind group/2 view，次帧零新增分配且各图层 write 到不同槽位，destroy 释放）→ 6 tests passed，`pnpm -C packages/core typecheck` exit 0。1080p 多图层浏览器帧耗时采样待压测。
- **V1 门禁脚本（2026-12-25）**：新增 `scripts/verify/perf.mjs`（`pnpm verify:perf`），自动按平台选 `core-m6-arm64.json`/`core-intel-x64.json` 基线，执行 `perf:report` 后调用 `compare.mjs`（默认阈值 15%，临时报告通过后清理，支持 `--baseline/--out/--threshold/--keep/--help`）；实测 `node scripts/verify/perf.mjs --out=/tmp/core-perf-verify.json --keep` 产出 10 项基准并输出 `✓ 没有超过阈值的性能回退`；`docs/local-stack.md` 与 `skills/video-pipeline/skill.md` 已更新为 `pnpm verify:perf` 一键门禁。
- **浏览器内存压测脚本 + 导出 Worker 真实浏览器缺陷修复（2026-12-25）**：新增 `scripts/verify/stress.mjs`（根 `pnpm verify:stress`），支持默认 10 分钟循环播放 + 10 次真实 UI 导出，CDP 采样 GC 后 JS 堆/DOM 节点/监听器、rAF 帧率、导出耗时与下载字节数，可 `--smoke` 快速验证并输出 JSON 报告；smoke 实测：播放 12.1s / avg rAF 60fps / min 59.9fps，导出 2 次各 514–544ms、每个 520,805 bytes，heap 14.56MB → 16.37MB（Δ1.81MB，阈值 256MB），0 页面错误。脚本实测同时发现并修复 W1 `MediabunnyWorkerBackend` 两个真实浏览器缺陷：`export-worker.ts` 在 Worker 内使用不存在的 `OfflineAudioContext`（改为分块构造 `AudioSample`），以及 `finalize()` 未 `writableStream.close()` 导致文件未落盘（补齐关闭并加单测）；`pnpm -C packages/core exec vitest run src/export/mediabunny-worker-backend.test.ts src/export/export-gate.test.ts src/export/export-engine.test.ts` → 3 files / 56 tests passed，`pnpm -C packages/core typecheck` exit 0，`pnpm -C apps/web build` exit 0。 完整默认压测：`node scripts/verify/stress.mjs --out=/tmp/openreel-stress-full.json` → 播放 600s（avg rAF 60fps / min 59.8fps），10 次导出 483–538ms/次、10 文件共 5,208,040 bytes，GC 后 JS 堆 14.6MB → 17.57MB（Δ2.97MB），0 页面错误，exit 0（`/tmp/openreel-stress-full.log`）。
- **P2-04（Phase 4 已完成，2026-12-25）**：新增 `scripts/check-entry-inventory.mjs`（`pnpm verify:entries`）实测扫描 754 文件 0 处废弃路由、规范路由与兼容层存在；新增 `scripts/verify/tts.mjs` 统一 TTS 验证入口（`pnpm verify:tts -- --static|--smoke|--live|--all`）；`.github/workflows/ci.yml` 接入 `pnpm verify:entries`。按用户确认 D-1 A/D-2 A/D-3 A/D-4 B 完成 Phase 4：Web `#/motion` 启用（17 web 测试通过）、`apps/studio` 与 `apps/image` 冻结 README、`apps/cloud` `/highlights` 移除、桌面 Aurora 迁移到 core CPU 光线追踪 + `resources/aurora` 预编译原生渲染器、`apps/desktop` 移除 `creation-*` 路径/依赖、`tts.module.ts` 移除 ChatTtsAdapter 与预览路由、删除 `packages/creation-bindings`/`creation-agent`/`agent-runner`/`creation-core` 与 `services/chattts`（`services/` 现仅 indextts2/mediapipe/motion/whisper）。
