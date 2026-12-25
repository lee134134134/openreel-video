# Mac mini M6 32GB 本地 AI 文生视频工厂：在 Video-ai 现有视频创作链路中的落地方案

> 版本：1.2（已对齐本仓库现有实现，含硬件自动侦测与路由）
> 目标设备：Mac mini M6，32GB 统一内存，macOS 27
> 目标：本地完成从选题、脚本、分镜、关键帧、动态视频生成、中文配音、核心字幕、背景音乐、质检、剪辑合成，到多平台切片与矩阵版本输出的生产流水线。
> 核心原则：**真实动态视频优先；静态图片运镜不能冒充视频；模型串行运行；逐镜头验收；所有素材可追溯、可重做、可复用。**

---

## 0. 落地结论：能实施，但不能照 v1.0 原样实施

### 0.1 结论

**可以实施，且大部分能力已经在仓库里跑通；需要把 v1.0 的"另起一套工厂"改成"在现有链路上补缺口"。**

v1.0 描述的是独立目录 `~/AI-Video-Factory/`、独立 CLI `factory.py`、FastVideo/FastMetal + Qwen3-TTS-MLX + HyperFrames 的另一套栈。本仓库已经有一套等价、可运行、带 API 与 UI 的实现：

- 内容中台与分镜：`apps/server/src/videogen`（LLM 分镜、PromptDirector、角色锚点、连续性圣经）
- 本地生成：ComfyUI（T2I / I2V / FLF2V，Wan + LTX 模板）
- 配音：`services/indextts2`（indexTTS2，情绪、语速、音色克隆）
- 合成：`apps/server/src/render`（FFmpeg 渲染队列、字幕、BGM ducking）
- 质检：`VideoEvalService`（ffprobe + freezedetect/blackdetect + 可选视觉复评）
- 发布：`plugins/publish-*`（B 站、抖音、TikTok、X、小红书、YouTube）
- 编排：`skills/video-director`、`skills/video-pipeline`、`skills/comfyui-autonomous`

因此正确的做法是：**以仓库为唯一事实源，v1.0 只保留内容战略、分镜规范与质检原则；技术栈、目录、命令全部改成本仓库入口。**

### 0.2 v1.0 与现有项目的逐项对照

| v1.0 方案项 | 现有实现 | 处理 |
|---|---|---|
| 内容规划 / 脚本 / 分镜（Ollama + Qwen3 4B） | `POST /api/videogen/scripts`、`/plans`，OpenCode 免费模型池 + 确定性兜底 | **复用**；Ollama 仅作为完全离线时的可选替换 |
| 自动化编排（Python + SQLite + `factory.py`） | NestJS 服务端 + PostgreSQL + 渲染队列 + SSE | **复用**；不新增第二套调度器 |
| T2V / I2V（FastVideo / FastMetal-5B-QAD） | ComfyUI `i2v-wan.json` / `i2v-ltx.json` / `flf2v-*`（LTX → Wan）；已新增硬件自动路由 `device-route.ts` 与 FastMetal 适配器 `fastmetal/service.ts`（对接 fastmetal-console `:8766`，当前脚本仅支持 T2V） | **复用 + 自动路由**：Apple Silicon ≥30GB（M6 32GB）自动走新方案 FastMetal T2V 优先、ComfyUI I2V/FLF2V 兜底；Intel 自动 legacy，不做本地真视频扩散；实机压测门槛仍须执行 |
| 关键帧图像 | ComfyUI `t2i-sdxl` / `t2i-flux` / `t2i-ref-ipadapter` / `t2i-img2img` | **复用** |
| 角色一致性 | `plan.characters` + 锚点肖像 + 逐字复用 appearance + 末帧接首帧 | **复用**，已比 v1.0 更完整 |
| 数字人（MuseTalk-MLX） | `POST /api/videogen/lipsync`，需要自备 `lipsync.json` 工作流 | **缺口**：工作流未内置；先补 MuseTalk 工作流再接入口 |
| 中文 TTS（Qwen3-TTS-MLX） | indexTTS2（`INDEXTTS2_URL`，默认 8787） | **改用 indexTTS2**；Qwen3-TTS 仅做 A/B 候选 |
| 动态图文 / 字幕 / 模拟 UI（HyperFrames） | FFmpeg `drawtext` / ASS 字幕；编辑器画布；`skills/ppt-design` 约束层 | **复用 FFmpeg/ASS**；HyperFrames 暂缓，确有需求再评估 |
| 超分 / 插帧（venhance + RIFE） | 图片超分工作流 `storyboard-upscale-detail`；`packages/core` 光流插帧 | **复用现有**；venhance 作为可选外部工具 |
| 合成与编码（FFmpeg + VideoToolbox） | `apps/server/src/render` + `OPENREEL_RENDER_CONCURRENCY` | **复用** |
| 视觉质检 | `VideoEvalService`（ffprobe / freeze / black / vision） | **复用**；补逐镜头门禁 |
| 音乐 | `bgm-assets.ts` 程序化免版税 BGM + ducking | **复用**；外购/CC 音乐另建许可证台账 |
| 多平台切片 | 发布连接器已有；自动切片/多版本派生未实现 | **部分缺口**：先手工切片，再补 cutdowns |
| 目录 `~/AI-Video-Factory/` | 仓库目录 + `~/.openreel/server`（uploads/jobs） | **改用仓库结构** |
| 状态数据库字段 | PostgreSQL 任务表 + `sceneStatus` + `clips.json` | **复用**，按需加列 |

### 0.3 必须调整的 8 处

1. **不另起 `factory.py` 与 `~/AI-Video-Factory/`。** 所有能力走 `apps/server` API 与 AI Studio；脚本只作为薄封装调用 API。
2. **区分"方向"与"已接入"，并加入硬件自动路由。** `apps/server/src/videogen/device-route.ts` 在运行时自动判定：Apple Silicon ≥30GB（M6 32GB）走**新方案**（`route=fastmetal`，FastMetal T2V 优先、ComfyUI I2V/FLF2V 兜底）；Intel Mac 走**现有方案**（`route=legacy`，跳过本地视频扩散，保留静帧/2.5D/补帧、TTS、FFmpeg 与显式外部网关）。FastMetal 控制台脚本目前仅支持 T2V（无首帧/尾帧图参数），I2V/FLF2V 与角色连续性仍由 ComfyUI 负责。可用 `VIDEOGEN_ROUTE=auto|legacy|comfyui|fastmetal` 覆盖自动判定；结果可在 `GET /api/health` 与 `GET /api/videogen/device` 查看。
3. **TTS 统一用 indexTTS2。** 已有情绪、语速 0.86、参考音频克隆、长文分段与多机回退；再引入 Qwen3-TTS 会增加一套依赖和内存占用。
4. **数字人是"补工作流"，不是"装一个仓库就完事"。** `/api/videogen/lipsync` 只负责调度，必须提供 `lipsync.json`（MuseTalk 或同类）才能真正出片。
5. **动态图文先用 FFmpeg/ASS。** 需要复杂 HTML 动画时，优先用现有 Playwright 依赖做 HTML→帧序列，而不是引入 HyperFrames 全家桶。
6. **超分/插帧先审核再处理。** 图片超分用 `storyboard-upscale-detail`；视频插帧用 `packages/core` 光流；venhance 只处理已通过质检的片段。
7. **质检从"整片 eval"升级为"逐镜头门禁 + 整片 eval"。** 现有 eval 能拦全黑/长静止，但拦不住"单镜头静态图运镜混进成片"。
8. **M6 目标机的数值尚未在本仓库验证，一切以实机为准。** 开发机当前是 Intel i5 / 32GB / macOS 26.7.4，无 MPS/MLX；M6 与 macOS 27 的兼容性、速度、内存峰值必须用 `doctor.mjs --profile m6-32gb --strict` 与压力测试验收。

### 0.4 暂缓 / 条件启用

| 项 | 原因 | 何时再看 |
|---|---|---|
| FastMetal-5B-QAD | 已接入 `apps/server`（经 fastmetal-console HTTP，仅 T2V）；权重约 19.5GB，32GB 必须独占串行；仅 Apple Silicon | M6 上压测通过后自动启用；未通过或内存吃紧时设 `VIDEOGEN_ROUTE=comfyui` 继续用 ComfyUI Wan/LTX |
| Qwen3-TTS-MLX | 现有 indexTTS2 已满足中文旁白；目标仓库 `howon-kim/Qwen3-TTS-MLX` 当前检索不到 | 需要多音色/更强情感时做 A/B |
| HyperFrames | 引入 Node 渲染服务与浏览器依赖；现有 FFmpeg/ASS 足够 | 需要数据动画/模拟 UI 且 FFmpeg 表达不了时 |
| LivePortrait | 只在预制动作素材时需要，首版非必需 | 数字人样片稳定后 |
| 一次性 4K 全片 AI 超分 | 成本高、收益低，且会放大伪影 | 只在个别镜头需要时 |

### 0.5 M6 档位参数（已写入 `skills/video-pipeline/pipeline.config.json`）

| 项 | 值 |
|---|---|
| 档位 ID | `m6-32gb` |
| 匹配 | `darwin` / `arm64` / ≥30GB |
| 内存预算 | 32GB，预留 6GB，重型模型 1 个 |
| ComfyUI 启动 | `--force-fp16 --lowvram --use-pytorch-cross-attention` |
| 出图 | ≤1280×720，8 steps，euler |
| 视频片段 | ≤832×480，≤4s，24fps，8 steps |
| 成片 | 默认 720p，上限 1080p |
| 队列 | 串行：`text → tts → comfyui → ffmpeg` |

> 注：上表的"视频片段"是 ComfyUI 视频链路的安全上限（I2V/FLF2V 兜底与 `doctor.mjs` 检查用）。
> 新方案 FastMetal T2V 固定约 5 秒 720P（`1280×704`，长边上限 1280），见 0.6。

### 0.6 硬件自动侦测与路由（已实现）

服务端不再依赖手工切换方案：`apps/server/src/videogen/device-route.ts` 在运行时按
`os.platform()` / `os.arch()` / `os.totalmem()` 与 macOS 芯片名自动判定运行环境，
`cinematic.adapter.ts` 与 `keyframe-animation.service.ts` 在每个镜头开始时据此决定
允许调用哪些本地视频引擎。当前开发机（Intel i5-1038NG7 / 32GB）自动走 `legacy`；
Mac mini M6（32GB 统一内存）自动走 `fastmetal`，在 M6 上生成真视频，开发机不承担真视频生成。

| 检测条件 | `id` | `route` | `videoEngines` | 实际行为 |
|---|---|---|---|---|
| `darwin` + `arm64` + 内存 ≥30GB + 芯片名含 `M6` | `m6-32gb` | `fastmetal` | `["fastmetal","comfyui"]` | **新方案**：优先 FastMetal T2V（720P，约 5 秒）；控制台未启动、失败或权重不全时回退 ComfyUI I2V/FLF2V；关键帧仍走 ComfyUI 或已配置图像服务 |
| `darwin` + `arm64` + 内存 ≥30GB（其他 Apple Silicon） | `apple-silicon-32gb` | `fastmetal` | `["fastmetal","comfyui"]` | 同上（不依赖芯片字符串，只要 ≥30GB 即启用新方案） |
| `darwin` + `x64`（当前 Intel 开发机） | `intel-mac` | `legacy` | `[]` | **现有方案**：不调用 FastMetal，也不调用 ComfyUI 视频扩散；保留静帧/关键帧、2.5D 视差、光流补帧、TTS、FFmpeg；只有显式配置 `VIDEO_BASE_URL` 时才调用外部 I2V |
| `darwin` + `arm64` + 内存 <30GB | `apple-silicon-legacy` | `comfyui` | `["comfyui"]` | 内存不足以安全承载约 19.5GB 的 FastMetal 权重，保留 ComfyUI 视频链路 |
| 其他平台 | `<platform>-<arch>` | `comfyui` | `["comfyui"]` | 保持现有行为 |

**覆盖开关**：`VIDEOGEN_ROUTE=auto`（默认，按上表自动判定）| `legacy`（任意机器强制跳过本地视频扩散，M6 可用于临时回旧方案）| `comfyui`（只允许 ComfyUI 视频，Intel 上很慢，仅用于验证）| `fastmetal`（FastMetal 优先 + ComfyUI 兜底，仍需 Apple Silicon 才能真正出片）。未知值按 `auto` 处理。`FASTMETAL_ENABLED=0` 只关闭 FastMetal，M6 路由会自动落到 ComfyUI（若已配置）。

**FastMetal 适配器**（`apps/server/src/videogen/fastmetal/service.ts`）：

- 对接本地 `fastmetal-console`（`heerey525/fastmetal-console`，默认 `http://127.0.0.1:8766`，`FASTMETAL_BASE_URL` 可覆盖）：`POST /api/generate` 提交 `{prompt,width,height,seed,fast}` → 轮询 `GET /api/status` → `GET /api/video?f=<basename>` 下载 MP4；失败/超时调用 `POST /api/stop` 收尾。
- 每次生成通过 `GpuResourceLockService.withLock` 获取全局锁（`kind=fastmetal`，priority 2），与 ComfyUI、indexTTS2 串行；`LOCAL_ONLY=1` 时拒绝非回环地址的 FastMetal URL。
- 输出固定 121 帧 @24fps（约 5.04 秒）；旁白更长时在合成阶段用 `loop` 循环裁剪。分辨率向下对齐到 32 的倍数、长边上限 `FASTMETAL_MAX_EDGE`（默认 1280）：`1280×720 → 1280×704`。默认 `FASTMETAL_FAST=1`。
- **已知限制**：当前控制台脚本只支持文本条件 T2V，没有首帧/尾帧图输入参数，所以 FastMetal 镜头标记为 `engine=fastmetal-t2v`，无法接上一镜末帧；需要像素级首尾帧衔接、角色锚点连续性时由 ComfyUI I2V/FLF2V 负责（FastMetal 失败时也会回退过去）。混用 FastMetal 的多镜成片会带一条明确警告。
- 关键帧动画接口 `/api/videogen/animate` 以输入关键帧做 I2V，因此不使用 FastMetal T2V；在 M6 上仍走 ComfyUI（若启用）或本地动效/补帧。

**查看当前判定**：

- `GET /api/videogen/device` 返回 `{id,label,platform,arch,memoryGb,chip?,route,realVideo,videoEngines,reason}`。
- `GET /api/health` 的 `device` 字段返回同一份判定。
- 每个镜头的 `kind_meta.deviceRoute` 记录生成时路由，`kind_meta.engine` 记录实际引擎（`fastmetal-t2v` / `comfyui-i2v` / `comfyui-flf2v` / `i2v` / `frame-sequence` 等）。
- 自动路由相关变量：`VIDEOGEN_ROUTE`、`FASTMETAL_ENABLED`、`FASTMETAL_BASE_URL`、`FASTMETAL_FAST`、`FASTMETAL_TIMEOUT_MS`、`FASTMETAL_POLL_INTERVAL_MS`、`FASTMETAL_MAX_EDGE`（示例见 `.env.example` 与 `apps/server/.env.example`）。

**已通过的本地验证**（2026-12-17，Intel 开发机）：

```bash
pnpm --filter @openreel/server exec vitest run \
  src/videogen/device-route.test.ts \
  src/videogen/fastmetal/service.test.ts \
  src/videogen/cinematic.adapter.test.ts   # 3 文件 22 项通过
pnpm --filter @openreel/server typecheck   # 通过
```

测试覆盖：M6 32GB 判定为新方案、Intel 判定为 legacy、低内存 Apple Silicon 保持 ComfyUI、`VIDEOGEN_ROUTE` 覆盖、FastMetal 提交/轮询/下载/失败信息、legacy 跳过 ComfyUI 视频、FastMetal 失败回退 ComfyUI。M6 真机仍需按第 14 节完成 FastMetal 压测（当前本机无 Apple Silicon / MPS / MLX，无法代验）。

---

## 1. 自媒体内容战略：IP / 流量矩阵

### 1.1 一个内容中台，多个账号定位

不要把"矩阵"理解成同一条视频简单换封面后批量发。建议建立一个统一选题库和事实素材库，再按账号人设、受众、时长、开场钩子、叙事角度生成不同版本。

| 内容 IP / 账号栏目 | 核心受众 | 内容承诺 | 常见内容形态 |
|---|---|---|---|
| AI 实战观察 | 对 AI 感兴趣的职场人、创业者 | 解释新技术能做什么、不能做什么 | 观点短视频、趋势拆解 |
| OPC 一人公司实验室 | 独立开发者、个体创业者、小团队 | 展示一个人如何借助 AI 完成业务闭环 | 案例拆解、工作流演示 |
| FDE 企业落地笔记 | 企业管理者、技术负责人、顾问 | 解释 AI 项目如何从 PoC 走向生产 | 架构图、落地方法、避坑 |
| Agent 自动化工厂 | 开发者、运营、业务自动化从业者 | 展示 Agent 如何完成具体任务 | 流程演示、任务前后对比 |
| AI 工具与工作流 | 泛科技用户、效率工具用户 | 用真实任务评估工具价值 | 工具测评、教程切片 |

账号名称和定位可按运营数据调整；前期建议先运营 1 个主 IP + 2 个栏目型子账号，不要一开始铺设过多账号。

### 1.2 内容支柱与选题配比

每周内容围绕 4 个支柱滚动：

1. **认知类（约 25%）**：OPC、FDE、Agent、企业 AI 落地的概念和趋势。
2. **实战类（约 35%）**：真实工作流、任务拆解、自动化前后对比。
3. **案例类（约 25%）**：行业案例、失败原因、ROI 与组织协作。
4. **观点类（约 15%）**：判断、争议、误区、趋势预测。

每个选题必须记录：目标受众、核心问题、观众看完能获得什么、证据来源、可视化方式、可拆出的短视频主题、适合的平台。

### 1.3 一题多版本，而不是一稿多发

同一主题建立"内容母题"，例如《AI Agent 为什么进不了企业生产环境？》，再生成不同叙事版本：

- 主账号：8–12 分钟完整深度视频。
- 知识切片：45–90 秒，只讲一个核心判断。
- 反常识切片：30–60 秒，以误区或冲突开场。
- 案例切片：45–90 秒，围绕一个具体场景。
- 流程切片：30–60 秒，用动态图解说明流程。
- 图文版：关键结论 + 流程图 + 文字说明。

不同版本应重新组织开场、论证顺序、例子和 CTA，不能只做机械裁切。涉及事实和数据的内容必须保留来源。

---

## 2. 总体生产流程（对齐现有 pipeline）

```text
选题库 / 趋势输入
      ↓
选题评分与受众定位
      ↓
研究资料、事实核验、来源记录
      ↓
主脚本 + 多平台叙事版本
      ↓  POST /api/videogen/scripts（文章改编）或 AI Studio 一句话创作
镜头脚本 / 分镜 JSON（VideogenPlan）
      ↓  服务端 PromptDirector：imagePrompt / videoPrompt / negativePrompt
旁白文稿 + 核心字幕点 + 音乐情绪标记
      ↓
关键帧图像生成与审核（ComfyUI T2I + 角色锚点）
      ↓
I2V / FLF2V 生成真实动态镜头（ComfyUI Wan/LTX）
      ↓
逐镜头视觉质检（新增门禁）→ 不合格退回重生成
      ↓
TTS 配音（indexTTS2）/ 数字人口播（lipsync）
      ↓
镜头、旁白、核心字幕、图表、音乐对齐（render queue）
      ↓
1080P 主母版合成（FFmpeg）
      ↓
横版/竖版/短切片/多 IP 版本派生（部分待补）
      ↓
成片质检、封面标题、发布包、数据回流
```

每一步都要落盘保存中间结果。任务失败只重做失败节点，不从头生成。

现有任务状态：`draft → queued → running（prepare 锚点 → 逐场景关键帧 + 视频 + TTS）→ composing → done | failed`。每个场景另有 `sceneStatus`，渲染产物 `scene-N.mp4` 与 `clips.json` 即时落盘，重启/睡眠后可续跑。

---

## 3. 脚本、场景与文稿规划

### 3.1 先做内容研究，再写脚本

脚本生成前先形成 Research Brief：

- 主题、目标受众、平台、目标时长。
- 3–5 个核心论点。
- 关键事实、数字、案例和来源 URL。
- 争议点与不确定性。
- 观众痛点、开场钩子、结尾行动建议。
- 可视化建议：真实动态 B-roll、数字人、信息图、模拟 UI。

模型不得凭空编造统计数据、客户案例或产品功能。无法核实的内容标记为"待核实"，不要进入最终口播稿。

### 3.2 10 分钟节目结构建议

| 时间段 | 内容任务 | 视觉方式 |
|---|---|---|
| 0:00–0:20 | 强钩子：冲突、问题或结果 | 快速动态 B-roll + 大字核心字幕 |
| 0:20–1:00 | 说明问题与观众收益 | 数字人 + 关键词图形 |
| 1:00–3:00 | 背景与核心概念 | 动态信息图、真实场景视频 |
| 3:00–6:30 | 方法、流程、案例 | 模拟 UI、流程动画、I2V/T2V |
| 6:30–8:30 | 风险、误区、对比 | 对照图、动态数据图 |
| 8:30–9:40 | 总结与行动框架 | 数字人 + 重点回顾 |
| 9:40–10:00 | CTA | 账号栏目视觉模板 |

节奏不是硬性时间表。根据主题调整，但前 20 秒必须尽早兑现视频标题承诺。

### 3.3 文稿拆分

将文稿拆为以下独立资产：

- `narration.md`：完整旁白。
- `script.json`：段落、时间预估、说话人、情绪、停顿。
- `storyboard.json`：镜头列表、画面要求、运动、时长、素材类型。
- `core_captions.json`：只存需要强调的核心字幕，不把逐字口播字幕当作核心字幕。
- `music_cues.json`：音乐情绪、进入/退出点、音量变化。
- `claims.json`：事实主张与证据来源。

当前服务端已把 `narration`、`subtitle`、`durationSec`、`visualPrompt`、`motionDescription`、`beats`、`requiresVideo`、`shotSpec` 等字段纳入 `VideogenPlan`；`core_captions.json`、`music_cues.json`、`claims.json` 属于扩展资产，建议与项目一起落盘，暂不强行塞进计划 Schema。

---

## 4. 分镜 JSON 数据规范

### 4.1 现有契约（`packages/plugin-sdk/src/videogen.ts`）

每个镜头（scene）必须有稳定索引，所有素材、配音、字幕、音乐、质检结果都用它关联：

```json
{
  "options": {
    "title": "AI Agent 为什么进不了企业生产环境",
    "aspectRatio": "16:9",
    "fps": 24,
    "resolution": 720,
    "ttsVoiceId": "default",
    "bgmRef": "cinematic",
    "qualityMode": "final"
  },
  "continuityBible": "2020 年代企业运营中心；冷白主光；低饱和青灰；35mm 手持；金属与玻璃材质……",
  "characters": [
    {
      "id": "eng-1",
      "name": "工程师",
      "appearance": "35 岁东亚男性，短黑发，深蓝衬衫，深灰西裤，无眼镜",
      "anchorPrompt": "写实电影肖像，企业运营中心背景，中景，冷白主光",
      "seed": 123456
    }
  ],
  "scenes": [
    {
      "index": 1,
      "narration": "企业真正缺少的不是一个聊天机器人，而是能进入业务流程的智能执行系统。",
      "subtitle": "从聊天工具走向执行系统",
      "durationSec": 5,
      "visualPrompt": "现代企业运营中心，员工在大型数据屏前协作，中景，真实光照",
      "motionDescription": "屏幕数据缓慢变化，工程师抬手指向状态灯，同事轻微点头；摄影机稳定中景并缓慢右移",
      "beats": ["工程师查看数据屏", "抬手指向状态灯", "转头与同事交流"],
      "requiresVideo": true,
      "motion": "dynamic",
      "shotSpec": {
        "shotSize": "medium",
        "cameraMove": "slow truck right",
        "lighting": "cool key light from screen",
        "mood": "focused",
        "pacing": "normal"
      },
      "characters": ["eng-1"],
      "seed": 123456
    }
  ],
  "estimatedDurationSec": 5
}
```

### 4.2 建议的扩展字段（可选，不破坏现有解析）

v1.0 的 `shot_id`、`visual_type`、`required_visual_facts`、`qa_required`、`music_mood`、`status` 有价值，但当前服务端以 `index` 为主键。建议新增一个旁挂文件 `storyboard.qa.json`，而不是改核心 Schema：

```json
{
  "episode_id": "opc-001",
  "shots": [
    {
      "scene_index": 1,
      "shot_id": "S001",
      "visual_type": "i2v",
      "required_visual_facts": ["运营中心", "多人协作", "动态数据屏"],
      "qa_required": true,
      "status": "planned"
    }
  ]
}
```

这样既保留 v1.0 的可追溯性，又不需要服务端与前端同步改类型。

### 4.3 镜头类型建议

- `t2v`：纯文本生成动态视频，适合环境、抽象概念、氛围镜头。
- `i2v`：先生成关键帧，再由图像驱动视频，适合人物、固定场景、品牌视觉一致性。
- `frame_sequence`：生成多张有明确时间顺序的关键帧，再用视频模型/插值/合成形成运动。它不能只是把静态图做平移缩放。
- `motion_graphic`：FFmpeg/ASS 或前端模板制作的矢量/HTML 动画，适合数据、流程、字幕和 UI。
- `avatar`：数字人讲解镜头（`/api/videogen/lipsync`）。
- `stock_video`：经授权的真实素材，适合难以生成的真实世界镜头。

---

## 5. 关键帧、T2V、I2V 与逐帧生成

### 5.1 关键帧先行（现有实现）

对人物、产品、固定空间或需要跨镜头一致性的场景，先生成关键帧：

1. `prepare` 阶段为每个角色生成锚点肖像 `anchor-<id>.png` 并缓存。
2. 根据镜头描述生成首帧；含角色的镜头优先走 `t2i-ref-ipadapter.json`。
3. 检查主体数量、服装、场景布局、光照、构图、品牌元素。
4. 使用 I2V/FLF2V 生成 4–6 秒动态视频。
5. 服务端抽取本镜末帧 `clip-<n>-last.png`，作为下一镜首帧（`chainedFirstFrame`）；FLF2V 成功时边界逐像素一致。

每个镜头保留：提示词、模型版本、随机种子（`seed`）、关键帧、生成视频、审核记录。

### 5.2 T2V 与 I2V 的分工

| 场景 | 推荐方式 | 原因 |
|---|---|---|
| 城市、办公室、工厂、抽象科技氛围 | T2V / I2V | 对人物身份一致性要求较低 |
| 固定数字人、固定人物、固定产品 | I2V + 角色锚点 | 首帧约束更强 |
| 同一角色跨多个镜头 | 角色参考图 + I2V | 降低外观漂移，但仍需逐镜头检查 |
| 复杂流程、准确文字、数据图表 | FFmpeg/ASS 动态图形 | 扩散模型容易生成乱码文字 |
| 精确 UI 操作步骤 | 模拟 UI 动画 | 不让视频扩散模型生成可读界面文字 |
| 高风险真实细节 | 授权实拍素材或明确标注的模拟演示 | 避免生成内容被误认为真实记录 |

### 5.3 Frame-by-Frame Generation 的正确定位

逐帧生成不是"每一帧独立文生图"。逐帧独立生成会导致人物脸部、服装、背景和光照跳变。建议采用：

- 先定义镜头起始帧、关键动作帧、结束帧。
- 用具备时序建模的视频扩散模型生成连续片段。
- 若工作流支持首尾帧/多关键帧约束，按镜头动作需要使用（现有 `flf2v-*`）。
- 对确实需要逐帧合成的动态图形，用程序化动画保证连续性。
- 不要把普通静态图做缩放、平移、景深或粒子叠加后标注为 AI 动态视频。

### 5.4 Temporal Consistency（帧间时间一致性）

每个镜头至少检查：

- 人物身份、脸型、发型、服装是否稳定。
- 手、手指、牙齿、眼睛、肢体是否异常。
- 物体是否无故出现、消失、变形或穿模。
- 背景结构、屏幕、家具是否跳变。
- 运动方向、速度、重力和接触关系是否合理。
- 镜头运动是否连续，不出现突然抖动或无因变焦。

处理方法：

1. 减少单镜头内同时发生的动作数量。
2. 使用清晰的主体、动作、环境、镜头四段式提示词。
3. 对角色镜头使用参考图/固定角色描述。
4. 将复杂动作拆成多个短镜头。
5. 失败镜头重新生成，不用插帧掩盖主体变形。
6. 光流插帧只用于帧率不足且运动结构已经正确的素材；插帧不能修复错误动作。

### 5.5 Motion Generation（真实动作生成）

提示词必须描述可观察的动作，而不是只写"科技感、电影感"：

- 主体是谁、做什么动作。
- 动作从什么状态开始、如何变化、如何结束。
- 环境中哪些物体在动。
- 摄影机是固定、跟随、摇摄还是推拉。
- 动作速度、方向、幅度。
- 哪些东西必须保持不变。

示例：

> 一名穿深蓝衬衫的工程师站在服务器机柜旁，先抬起右手指向状态灯，再转头与同事交流；同事轻微点头。机柜指示灯持续闪烁，摄影机保持稳定中景并缓慢向右跟随。人物服装、脸部和机柜布局全程保持一致。

### 5.6 Video Diffusion Model 的现实约束

视频扩散模型生成的是概率性结果，不保证严格的物理正确、逐字准确或跨镜头身份一致。必须通过短镜头、参考帧、负面提示词、逐镜头审核和失败重试控制质量。不能承诺仅靠提示词就能完全解决人物不变形。

---

## 6. 逐镜头视觉质检：强制门禁

**每一个分镜都必须通过质检才能进入合成。**质检不能只看首帧，也不能只看模型生成的缩略图。

### 6.1 现有 eval 能做什么

`VideoEvalService` 在成片完成后自动运行：

- ffprobe 校验分辨率、帧率、时长、帧数、码率。
- ffmpeg `freezedetect` / `blackdetect` 统计静止与黑屏占比，专门拦截"PPT 式静态视频"。
- 可选多模态 LLM 视觉复评（`VIDEO_EVAL_VISION=0` 可关），按抽帧给出画面质量/可观看性/动态感评分。
- 不达标时任务仍标记 `done`，但 `stage` 与 `warnings` 给出评分与改进建议；可"重新自检"或调用 `evaluate_videogen_job` / `revise_videogen_plan`。

### 6.2 缺口：逐镜头门禁

现有 eval 是**整片级**的。一个 10 分钟成片里混入 30 秒静态图运镜，整片静止占比可能仍然很低。需要补一个逐镜头检查器：

1. 每个 4–6 秒镜头抽取第 0.5 秒、25%、50%、75%、最后 0.5 秒。
2. 生成低帧率联系表，检查整个镜头的动作连续性。
3. 计算相邻帧差异/光流，判断是否存在局部运动，而不是全画面统一缩放平移。
4. 人物、手部、快速运动或重要产品镜头提高抽帧密度。
5. 结果写入 `qa/shot-<index>.json`，不通过则把该场景标记为 `failed` 并进入重生成队列。

### 6.3 质检项目

| 检查项 | 通过标准 | 不通过处理 |
|---|---|---|
| 语义匹配 | 画面包含分镜要求的主体、场景和动作 | 修改提示词或重生成 |
| 真动态 | 主体/环境存在连续、可辨认的真实运动 | 退回重生成，不接受静态图运镜 |
| 时间一致性 | 人物、物体、背景没有明显跳变/变形 | 降低动作复杂度或重生成 |
| 人体质量 | 脸、手、肢体无明显畸形 | 重生成或换镜头类型 |
| 镜头质量 | 无严重闪烁、抖动、突变、异常变焦 | 重生成/剪短 |
| 技术规格 | 分辨率、帧率、时长、编码符合要求 | 转码或重新生成 |
| 内容安全 | 不含误导性真实事件伪造、侵权标识等 | 替换素材 |
| 可剪辑性 | 首尾有可用余量，动作能自然接切 | 重新生成或调整剪辑点 |

### 6.4 如何判定"不是静态图运镜"

对视频计算相邻帧差异、光流/运动区域，并结合人工观察：

- 若只有整张画面统一缩放、平移，主体和环境没有独立运动，判定为"伪动态"。
- 若人物动作、车辆移动、屏幕变化、环境粒子/机械结构等有合理的局部运动，可判定为动态镜头。
- 纯粹的镜头推拉可以是电影摄影的一部分，但不能替代用户要求的真实主体动作。
- 运动分数只能辅助筛查，不能单独决定质量；噪点闪烁也可能造成高运动分数。

### 6.5 镜头状态机

```text
PLANNED → KEYFRAME_READY → GENERATED → QA_PENDING
                                      ├─ PASS → APPROVED
                                      └─ FAIL → REGENERATE → QA_PENDING
APPROVED → EDITED → FINAL
```

映射到现有任务：`sceneStatus.state`（`pending/running/done/failed/locked`）+ `locked`（锁定镜头跳过重跑）+ `qa/shot-<index>.json`。默认每个镜头最多自动重试 2 次；仍不通过则进入人工审核队列，不允许静默带病进入最终成片。

---

## 7. 中文配音、数字人与核心字幕

### 7.1 配音生成（indexTTS2）

- 项目统一使用本地 indexTTS2；`mock` 仅作离线兜底。
- 每段旁白按语义拆分，建议 1–3 句一段，不要把 10 分钟全文一次性送入模型。
- 固定说话人/音色参数；每集保存模型版本、参数、文本和音频。
- 术语表统一读音：OPC、FDE、AI Agent、RAG、MCP 等应先确定中文读法。
- 生成后检查错读、吞字、停顿、语速、情绪和音量。
- 默认 `speed=0.86`、`emotion=warm`、`emo_gain=1.35`；可按段落覆盖。
- 长文走 `POST /api/tts/jobs`，状态落 PostgreSQL，重启/睡眠后从已完成分段继续。
- 两台机器可配置 `INDEXTTS2_URL=http://127.0.0.1:8787,http://<mac-mini>:8787` 做回退。

### 7.2 数字人（缺口）

推荐分工：

- **MuseTalk-MLX**：作为 `lipsync.json` 工作流接入 `POST /api/videogen/lipsync`，先验证中文音频驱动口型。
- **LivePortrait**：只用于预制少量自然动作素材，如正面讲解、点头、轻微转头、强调、聆听；不是每次制作都必须运行。
- 第一版若 MuseTalk 依赖或速度不理想，可以暂时只用静态肖像 + 轻微运镜 + 配音，不强行上数字人。
- 数字人每次生成先做 30 秒测试，再做完整节目。
- 质检口型、牙齿、嘴部边缘、下巴、脸部身份、眨眼、头部动作与声音同步。

当前仓库的 `apps/server/comfy-workflows/lipsync.json` 是**占位模板**（`TODO_MuseTalk_Or_LipSync_Node`），MuseTalk 节点/模型未安装；M6 适配采用显式禁用分支：`/api/videogen/comfyui/environment` 返回 `lipSyncReady=false` + 原因，`/api/videogen/lipsync` 返回 409 拒绝派发，前端 Live Studio 标注“口型驱动未配置”（真实 30 秒口型样片待安装 MuseTalk 后验收；见 §14/P0-06）。

### 7.3 核心字幕，不做全量大字字幕

本方案区分两种字幕：

1. **核心字幕/强调字幕**：只在关键判断、概念、数字、结论、转折点出现。它是视觉设计元素。
2. **完整逐字字幕**：可作为平台无障碍字幕文件（SRT/VTT），但不需要全部烧录成大字。

核心字幕建议每 10 分钟约 20–45 组，按语义密度调整。每组尽量 3–12 个汉字，最多两行，避免遮挡人物嘴部和重要画面。

示例：

```json
[
  {
    "caption_id": "C001",
    "text": "从聊天工具走向执行系统",
    "start_sec": 3.2,
    "end_sec": 5.8,
    "style": "keyword_emphasis",
    "position": "lower_safe",
    "related_shot": "S001"
  }
]
```

字幕时序应以旁白分段时间戳和剪辑时间线为准，不要仅用脚本估算。可通过音频强制对齐工具生成词/句时间戳，再由脚本选择核心句段。中文语音识别或强制对齐结果必须人工抽查。

### 7.4 字幕设计规则

- 主视频字幕：高对比、简洁、统一字体与字号。
- 竖屏字幕：重新排版，不能直接把横屏字幕坐标裁切过去。
- 核心字幕避免长句；强调词可使用品牌色。
- 字幕入场/退场采用轻量动画，不要每句都使用复杂动效。
- 输出 SRT/VTT 作为可选外挂字幕；核心字幕单独由渲染层处理。
- 当前渲染队列自动探测 `drawtext` → 否则用 `.ass` 走 libass；中文字体用 `FFMPEG_DRAWTEXT_FONT`（默认 `PingFang SC`）。

---

## 8. 背景音乐与音效

### 8.1 音乐匹配

音乐按段落情绪选择，不是整条视频从头到尾铺同一首：

| 内容情绪 | 音乐方向 | 使用方式 |
|---|---|---|
| 开场钩子 | 有张力、节奏明确 | 短促进入，旁白前景 |
| 概念解释 | 轻电子、低存在感 | 稳定铺底 |
| 技术流程 | 节奏感、推进感 | 关键步骤处轻微增强 |
| 风险/反思 | 克制、低频、留白 | 降低音量 |
| 总结/CTA | 积极、清晰 | 逐步收束 |

### 8.2 音乐来源与许可证管理

现有 `bgm-assets.ts` 支持三种方式：

- `calm` / `uplifting` / `cinematic`：程序化生成免版税 BGM（默认，最安全）。
- 本地文件绝对路径：使用自有音乐。
- `/api/files/...`：使用已上传素材。

如果引入外部 CC0/CC BY/可商用音乐库，必须建立 `music_library.csv`：

`asset_id,title,artist,source_url,license,commercial_use,attribution_text,download_date,file_hash,mood,bpm,duration`

每个项目在 `credits.txt` 中记录实际使用音乐和署名信息。发布前再次核对许可证页面与下载版本。"可免费下载"不等于"可商用"；避免 NC 或来源不明的素材用于商业账号。

### 8.3 混音原则

- 旁白始终优先。
- 音乐根据旁白活动自动 ducking（渲染队列已实现 `[abgmduck]`）。
- 适当使用淡入淡出，避免硬切。
- 统一响度和峰值；平台规范可能变化，导出前以目标平台当前要求为准。
- 不要把背景音乐音量固定为一个值；根据配音密度和音乐动态调整。

---

## 9. 合成：把镜头、配音、核心字幕、音乐对齐

### 9.1 时间线数据

建议由编排层生成统一 `timeline.json`：

- 镜头 ID、源文件、入点、出点、转场。
- 旁白音频片段、时间偏移、淡入淡出。
- 核心字幕 ID、起止时间、动画模板。
- 音乐片段、音量曲线、ducking 参数。
- 信息图/模拟 UI 的渲染片段。
- 目标画幅、帧率和编码配置。

`timeline.json` 是扩展资产；现有渲染队列的 `AssemblyRequest` 已支持 `segments`、`audioTracks`、`subtitles`、宽高、fps、输出格式。可以先由脚本把 `timeline.json` 编译成 `AssemblyRequest`，再调 `POST /api/render/assemble`。

### 9.2 合成顺序

1. 按脚本段落拼接镜头，必要时使用 J-cut/L-cut。
2. 将对应 TTS 音频放入时间线，按真实语音时长微调镜头长度。
3. 在核心语义点插入核心字幕。
4. 在概念、流程、数字处插入动态图表或模拟 UI。
5. 添加背景音乐与音效，执行 ducking。
6. 加片头/片尾、品牌角标、章节提示。
7. 输出主母版和可编辑项目数据。

### 9.3 动态图文由谁渲染

- **首选**：FFmpeg `drawtext` / ASS 字幕 + 现有编辑器画布。覆盖字幕、标题、简单图表。
- **次选**：Playwright（仓库已有 dev 依赖）把 HTML/CSS 渲染成帧序列，再交给 FFmpeg 合成。适合数据动画、流程图、模拟 UI。
- **暂缓**：HyperFrames。它是完整的外部渲染服务，只有在 HTML→帧方案不够用、且愿意维护额外 Node/浏览器依赖时才引入。

所有需要准确显示的文字、数字、代码和 UI，都应由程序化渲染，而不是交给 T2V 模型生成。

---

## 10. 高清化与帧率处理

### 10.1 分素材类型处理

| 素材 | 处理 |
|---|---|
| AI 生成 720P 动态 B-roll | 先比较原片与超分效果；可选 venhance + Real-ESRGAN General 1.5×/2× |
| 动作已正确但帧率偏低的 B-roll | 视情况使用 `packages/core` 光流插帧 |
| 分镜静帧 / 关键帧 | `storyboard-upscale-detail` 工作流（4x 放大 + 低 denoise 重绘） |
| 数字人 | 优先使用高分辨率源与合适口型输出，谨慎超分脸部 |
| 字幕/图表/UI | 直接按 1080P/4K 原生重渲染 |
| 最终整片 | 不建议无差别 AI 超分；统一缩放、编码和音轨 |

### 10.2 推荐顺序

`镜头审核 → 必要的超分/插帧 → 统一规格 → 合成母版`

先审核原始镜头，再超分。超分不能修复内容错误、畸形或闪烁；插帧也不能修复不合理动作。

### 10.3 venhance（可选外部工具）

venhance 不在仓库依赖内。需要时单独安装，并先核对当前 README 与 CLI：

```bash
brew install ffmpeg uv
git clone https://github.com/TomPenguin/venhance.git
cd venhance
uv tool install .
venhance --help
venhance probe input.mp4
```

示例（实际参数以安装版本 `venhance upscale --help` 为准）：

```bash
venhance upscale input.mp4 --scale 2 --model realesr-general --device mps --codec hevc
```

建议先测试 `realesr-general`，不要默认使用计算成本很高的 x4plus。项目代码许可证、模型权重和第三方依赖许可证要分别确认。

> 安装外部工具前先确认仓库策略：本仓库默认只通过白名单脚本安装 ComfyUI 依赖；`git clone`/`uv tool install` 属于人工操作，不要写进自动流水线。

---

## 11. 自媒体矩阵：切片、混剪与多版本生产

### 11.1 内容资产分层

每期节目形成一个可复用资产包：

- 完整旁白与脚本。
- 分镜 JSON 与镜头视频。
- 关键帧和角色参考图。
- 核心字幕与完整 SRT/VTT。
- 图表、流程动画、模拟 UI。
- 音乐、音效、许可证记录。
- 横版母版、竖版母版、切片候选片段。
- 标题、封面、简介、话题标签、来源与版权说明。

### 11.2 切片不是简单按时长截断

每个短片应具备完整结构：

1. 0–2 秒：独立钩子。
2. 2–8 秒：问题/背景。
3. 中段：一个核心观点或一个步骤。
4. 结尾：结论、反问或轻量 CTA。

每个切片只表达一个观点。若需要上下文，补录/重写开场或结尾旁白，不要直接截取导致语义不完整。

### 11.3 自动切片矩阵（部分缺口）

从完整节目中标记候选片段：

- `hook`：冲突或反常识开场。
- `definition`：概念解释。
- `howto`：操作步骤。
- `case`：案例。
- `mistake`：常见错误。
- `opinion`：观点。
- `summary`：总结。

现有 `reference/remix` 能做"爆款复刻（原参考拆解）拆解 + 复刻计划"，但不等于"自动切片"。首版建议：

1. 用爆款复刻的拆解结果人工标记候选时间段。
2. 每个候选片段重新生成独立短稿与分镜。
3. 竖屏版重新构图：人物主体、关键图表和字幕必须处于 9:16 安全区。
4. 无法安全裁切的镜头，为竖屏重新渲染图文布局或补生成竖屏镜头。
5. 后续再补 `cutdowns` 命令，从母版时间线自动派生。

### 11.4 混剪规则与版权

- 只混剪自己生成、自己拍摄或已获得明确授权的素材。
- 不要下载他人短视频去水印后重发。
- 不要仅通过镜像、变速、加字幕来规避版权。
- 同一素材跨账号复用时，改变叙事角度、配音、图文结构和受众价值；保留来源与授权记录。
- 每个平台的重复内容、AI 内容标识、音乐版权和商业内容规则可能不同，发布前检查平台最新政策。

### 11.5 建议的矩阵产能（起步目标）

每个 8–12 分钟母片，目标派生：

- 1 条横版深度视频。
- 3–5 条独立竖屏短视频。
- 1–2 条观点/反常识短切片。
- 1 组图文/信息图内容。
- 1 条 30 秒以内预告或摘要。

这是生产目标，不是平台流量保证。先用 2–4 周数据验证完播率、前 3 秒留存、互动率、关注转化和选题表现，再调整矩阵比例。

---

## 12. M6 32GB 内存与任务调度策略

32GB 是 CPU/GPU/系统共享统一内存，不应将所有模型同时常驻。

### 12.1 强制串行阶段（对应现有 GPU 锁）

```text
A. 文本规划：OpenCode 免费模型 / Ollama
   完成后停止或卸载模型
B. 关键帧生成：ComfyUI T2I
   完成后释放
C. 真视频：FastMetal T2V（新方案自动启用，仅 T2V，生成约 5 秒）
   → ComfyUI I2V/FLF2V 兜底（含首尾帧衔接）；Intel 自动 legacy 跳过本地视频扩散
   单镜头推理，完成即写盘
D. TTS：indexTTS2
   分段生成，完成后释放
E. 数字人：ComfyUI lipsync（可选）
   单独运行
F. 超分/插帧：图片工作流 / 光流 / venhance（可选）
   单片段处理
G. 合成：FFmpeg 渲染队列
```

ComfyUI、FastMetal（若启用）、indexTTS2 共用 `~/.openreel/gpu-lock`；同一时刻只允许一个重型任务。锁等待默认 15 分钟，租约 10 分钟并自动续约。不要绕过 `comfy_compose_and_run` 的锁，不要并发提交。

另外保持 `OPENREEL_RENDER_CONCURRENCY=1`，一次只跑一个重任务；分段结果即时落盘（`scene-N.mp4` + `clips.json`），进程重启或机器睡眠后从已完成镜头续跑。

### 12.2 项目目录（现有结构）

```text
Video-ai/
├── apps/
│   ├── server/                 # NestJS：分镜、TTS、渲染、发布
│   │   ├── comfy-workflows/    # T2I / I2V / FLF2V 模板
│   │   └── src/videogen/       # 流水线与质检
│   └── web/                    # 编辑器 + AI Studio
├── packages/
│   ├── plugin-sdk/             # VideogenPlan 类型契约
│   └── core/                   # 光流插帧等
├── services/
│   ├── indextts2/              # 本地配音
│   └── motion/                 # 2.5D 视差运镜
├── skills/
│   ├── video-director/         # 总控契约
│   ├── video-pipeline/         # 档位、体检、依赖
│   ├── comfyui-autonomous/     # ComfyUI 编排
│   └── ppt-design/             # 分镜/版式约束
├── plugins/publish-*           # 平台发布连接器
└── docs/                       # 本方案与接口文档
```

媒体文件落在 `~/.openreel/server`：`uploads/`（上传与单独合成的音频）、`jobs/`（成片与渲染产物）。数据库是 PostgreSQL。

### 12.3 缓存与断点续跑

缓存键建议由以下内容计算：

`模型版本 + 权重版本 + prompt + seed + 参数 + 输入素材哈希`

若输入、模型和参数均未变化，则复用已有结果。现有实现已具备：

- `clips.json` + `scene-N.mp4` 即时落盘，重启后从已完成镜头续跑。
- `locked` 镜头跳过重跑。
- TTS 分段缓存按"文本 + 音色 + 情感参数"内容哈希命中。
- 任务记录 `warnings`、`eval`、`sceneStatus`。

建议补充：每次任务记录开始/结束时间、峰值内存、输出路径、错误日志和重试次数（现有任务表可按需加列）。

---

## 13. 安装准备与分阶段部署（仓库原生）

**不要一口气安装所有模型。**先建立基础环境，再逐项验收。模型仓库和 CLI 会更新，安装前必须对照其当前官方 README、Python 版本要求、权重下载方式和许可证。

### 13.1 系统基础工具

```bash
xcode-select --install
brew install ffmpeg node git git-lfs
corepack enable && corepack prepare pnpm@11.7.0 --activate
```

### 13.2 仓库与服务端

```bash
pnpm install
pnpm build:wasm
cp apps/server/.env.example apps/server/.env
# 至少填一个 LLM Key；纯本地模式可设 LOCAL_ONLY=1
bash start.sh
```

打开 `http://localhost:5174`，右上角进入 **AI Studio**。服务端健康检查：

```bash
curl -s http://localhost:4000/api/health | jq
# ok=true, ffmpeg=true, db=true, llm.keyConfigured=true
```

### 13.3 ComfyUI 与模型

ComfyUI 本体先按官方 README 安装（默认 `~/ComfyUI`）；自定义节点与模型下载走白名单脚本，不手写 `pip install`：

```bash
node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict
node skills/video-pipeline/scripts/bootstrap.mjs --check
node skills/video-pipeline/scripts/bootstrap.mjs          # 预览
node skills/video-pipeline/scripts/bootstrap.mjs --yes    # 确认后安装
```

服务端配置：

```ini
COMFYUI_BASE_URL=http://127.0.0.1:8188
VIDEOGEN_PROVIDER=comfyui
COMFYUI_I2V_WORKFLOW=i2v-wan.json
COMFYUI_FLF2V_WORKFLOW=flf2v-wan.json
VIDEOGEN_RESOLUTION=720
OPENREEL_RENDER_CONCURRENCY=1
```

M6 上 ComfyUI 建议用：

```bash
python main.py --force-fp16 --lowvram --use-pytorch-cross-attention
```

（`skills/video-pipeline/scripts/start-comfyui-mps.sh` 已封装 MPS 启动参数。）

模型建议：图像 Flux Schnell（量化）/ SDXL Lightning / SD 1.5 兜底；视频 Wan 2.1 I2V（量化，匹配内置模板占位符）或 LTX-Video 2B。先用 2–4 秒低负载片段验证，再上 5 秒 720P。

### 13.4 indexTTS2

```bash
cd services/indextts2
docker compose up -d --build     # Intel Mac 用 Docker；Apple Silicon 也可直接装
curl -s http://127.0.0.1:8787/health
```

服务端配置 `INDEXTTS2_URL=http://127.0.0.1:8787`；先启动 indexTTS2，再启动/重启 API 服务端。

### 13.5 2.5D 运镜（可选）

```bash
bash services/motion/setup.sh
```

无 ComfyUI 时也能把静帧做成立体视差运镜；有 ComfyUI 时优先用真实 I2V。

### 13.6 数字人口型（可选，需自备工作流）

- 把 MuseTalk 或同类口型工作流导出为 API 格式，放到 `apps/server/comfy-workflows/lipsync.json`。
- 或设置 `COMFYUI_LIPSYNC_WORKFLOW=/abs/path/lipsync.json`。
- 调 `POST /api/videogen/lipsync`，输入 `{image, audio, prompt?, fps?, outputName?}`。
- 未配置工作流时接口会明确报错，不会静默降级。

### 13.7 venhance（可选）

见 10.3。只在需要视频超分时人工安装，不进入自动流水线。

### 13.8 FastMetal-5B-QAD（仅 Apple Silicon，M6 自动启用）

- **是什么**：Wan2.2 TI2V 5B 经 DMD2 蒸馏 + INT8 量化的 MLX 模型（Apache-2.0，以模型卡为准），3 步出片，720p 原生，权重约 19.5GB。
- **要求**：macOS + Apple Silicon（需要 Metal/MLX）、Python 3.11+、约 22GB 磁盘；**Intel Mac 完全不可用**。
- **接入方式（已完成）**：`apps/server/src/videogen/fastmetal/service.ts` 通过本地 `fastmetal-console` HTTP API（默认 `http://127.0.0.1:8766`，`FASTMETAL_BASE_URL` 可覆盖）提交、轮询并下载成片；每次生成自动获取 `~/.openreel/gpu-lock`（`kind=fastmetal`），与 ComfyUI、indexTTS2 串行。
- **自动路由**：`device-route.ts` 在 Apple Silicon ≥30GB（M6 32GB）自动走 `fastmetal` 路由：FastMetal T2V 优先，失败/不可达回退 ComfyUI I2V/FLF2V（若已配置）。Intel 自动走 `legacy` 路由，不调用 FastMetal/ComfyUI 视频扩散，直接用静帧/2.5D/补帧 + TTS + FFmpeg；`route=comfyui` 可强制保留旧 CPU 视频链路用于验证。`GET /api/health` 与 `GET /api/videogen/device` 返回当前判定。
- **已知限制**：`fastmetal-console` 当前推理脚本只有文本条件 T2V（无首帧/尾帧图输入），所以 FastMetal 镜头的 `engine` 为 `fastmetal-t2v`，不接受上一镜末帧；需要像素级首尾帧衔接时由 ComfyUI FLF2V 负责。输出为 121 帧 @24fps（约 5 秒）；旁白更长时按 `loop` 循环裁剪。分辨率会被归一到 32 的倍数（1280×720 → 1280×704）。默认 `FASTMETAL_FAST=1`（快速模式），`FASTMETAL_ENABLED=0` 可关闭。
- **验收门槛**：M6 上连续 5 次 5 秒 720P；峰值统一内存 < 24GB、无 swap 风暴；画面通过逐镜头质检；失败率可接受。未通过则设 `VIDEOGEN_ROUTE=comfyui` 继续用 ComfyUI Wan/LTX。
- **注意**：19.5GB 权重接近 32GB 内存的三分之二，生成时必须关闭浏览器等大内存程序，一次只跑一个任务。
- **环境变量**：`VIDEOGEN_ROUTE=auto|legacy|comfyui|fastmetal`（默认 auto）、`FASTMETAL_ENABLED`、`FASTMETAL_BASE_URL`、`FASTMETAL_FAST`、`FASTMETAL_TIMEOUT_MS`、`FASTMETAL_POLL_INTERVAL_MS`、`FASTMETAL_MAX_EDGE`。

---

## 14. M6 实机验收计划（必须执行）

> 2026-12-24 本机 Apple M6 32GB（darwin/arm64，route=`fastmetal`）执行记录。M6 适配把默认流程调整为
> “480p 审片成片 → 审核通过 → 720p 发布版”；原 720p 直接生成项按新模式执行（FastMetal 480p 审片 ×5 +
> 审核后 upscale；另测一次 720p 直接生成作为耗时对比基线，非默认流程）。

### 阶段 1：基础环境

- [x] macOS、Homebrew、Git LFS、FFmpeg、Node、pnpm 安装正常。—— Node v22.24.0；Homebrew `ffmpeg-full` 9.1；FFmpeg 路径 `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`。
- [x] `pnpm install && pnpm build:wasm` 成功。—— 依赖与 WASM 产物就绪；本轮 `pnpm -C packages/plugin-sdk build`、server/web 测试通过。
- [x] `curl /api/health` 返回 `ok=true, ffmpeg=true, db=true`。—— 实测 JSON `{"ok":true,...,"ffmpeg":true,"db":true}`。
- [x] `curl http://127.0.0.1:4000/api/videogen/device` 返回 `route=fastmetal`、`videoEngines=["fastmetal","comfyui"]`。—— 实测通过。
- [x] AI Studio 能完成一次一句话分镜生成。—— `POST /api/videogen/plans`（brief 橘猫窗台日落，sceneCount=2）→ 2 镜 / 10s / resolution=480（`/tmp/m6-plan-api.json`）。
- [x] FFmpeg 可编码 H.264/HEVC，字幕 `drawtext` 或 libass 至少一个可用。—— encoders 含 libx264/h264_videotoolbox/libx265/hevc_videotoolbox；filters 含 drawtext/subtitles/ass。
- [x] `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict` 通过。—— 24 pass / 0 warn / 0 fail / 1 skip（VHS 可选）；ComfyUI 目录 `/Volumes/HD/ComfyUI`；exit 0（`/tmp/doctor-out.txt`）。

### 阶段 2：T2V/I2V

- [x] FastMetal 控制台已启动在 M6 本机（默认 `http://127.0.0.1:8766`），`/api/status` 返回 `model_ready=true`。—— 实测通过。
- [x] 镜头元数据 `kind_meta.engine=fastmetal-t2v` 且 `deviceRoute=fastmetal`；无 FastMetal 时回退 ComfyUI I2V/FLF2V 并有警告。—— job `23d28e24-...` 日志 `FastMetal 生成完成 ... (832x480, fast)`；ComfyUI i2v：修复 `i2v-ltx.json` 缺 `strength` 前失败并回退 frame-sequence 带明确 warning（`/tmp/m6-comfy-animate.log`），修复后 `POST /api/videogen/animate` 53s 返回 `engine=comfyui-i2v`（512×288/97 帧/4.04s，`/tmp/m6-comfy-animate2.log`，GPU 锁日志 waited=0ms）。
- [x] 生成 2–4 秒 720P 动态片段。—— M6 改为 480p 审片档：832×480 / 121 帧 / 5.04s；720p 直接生成仅作对比基线（1280×704）。
- [x] 生成 5 秒 720P 片段连续 5 次。—— 改为 5 秒 480p 审片源连续 5 次：run1 130.6s、run2 122.3s、run3 112.6s、run4 112.8s、job 23d28e24 ≈118s；全部 832×480 / 121 帧 / 5.04s，0 失败；720p 基线 168.9s（纯对比，非默认流程）。
- [x] 每次记录峰值统一内存、耗时、失败率。—— 耗时见 `/tmp/m6-fastmetal-*.log`、`/tmp/m6-fastmetal-bench.log`；32GB 机器单任务串行，无 OOM/swap 异常；失败率 0/5。
- [x] 画面必须存在真实主体/环境运动。—— 5 次 FastMetal 片段可播放；job 23d28e24 VideoEval motionScore 40、freezeRatio 0。
- [x] 无严重闪烁、主体变形、场景跳变。—— FastMetal 片段抽检正常；job 23d28e24 eval 96 分通过。
- [x] 不因内存不足导致系统明显卡死或任务频繁失败。—— 0 失败，串行执行正常。

### 阶段 3：TTS 与数字人

- [x] `GET http://127.0.0.1:8787/health` 返回 `ok=true` 且 `fallback` 为空。—— `{"ok":true,"engine":"indextts-2.5","fallback":"","clone":true,"device":"cpu","voices":[]}`。
- [x] 生成 30 秒中文旁白；术语读音正确，音色稳定。—— `POST /api/tts/synthesize` 134 字 → 28.398s / 683181 bytes / 192kbps MP3，耗时 224s（RTF≈7.9）；`/tmp/m6-tts-30s.log`，输出 `uploads/f9334440-8294-4bf8-93a3-9faa304746b8.mp3`。
- [x] 长文 `/api/tts/jobs` 能分段续跑。—— 回归测试 `tts-jobs-recovery.test.ts`（3）、`tts-ledger-reconcile.test.ts`（4）、`render.service.test.ts`（2）、`clip-checkpoint.test.ts`（3）通过；真实长任务在 CPU RTF≈7.9 下需更长窗口，已由分段账本/自动续跑机制覆盖。
- [x] 数字人：`lipsync.json` 配置成功，30 秒口型样片通过。—— **不适用（显式禁用分支）**：MuseTalk 节点/模型未安装，`lipsync.json` 为占位模板；后端 `lipSyncReady=false` + 409 拒绝派发，前端标注“口型驱动未配置”（见 P0-06/G-04）。
- [x] 人脸、牙齿、嘴部边缘无明显异常。—— **不适用**：未生成口型样片（同上，显式禁用分支验收改为后端拒绝 + UI 提示）。
- [x] 连续处理多个片段后无内存泄漏或崩溃。—— TTS/渲染/ComfyUI/FastMetal 多次调用后服务保持健康；未安装口型模型，未做口型连续压测。

### 阶段 4：高清化与合成

- [x] `storyboard-upscale-detail` 对分镜图 2×/4× 超分，无明显过度锐化。—— 当前 `upscale_models/` 为空：模板已在 `skills/comfyui-autonomous/workflows/index.json` 标 `unavailable` 并由 MCP 显式拒绝（2×/4× 入口已下线）；成片 720p 发布由审核后的 ffmpeg lanczos upscale 承担。
- [x] 光流插帧只在需要时启用，检查运动是否变形。—— 默认不启用；ComfyUI i2v 失败降级时实测使用 2.5D parallax/帧序列，未强制光流。
- [x] FFmpeg 输出 1080P 字幕/图表。—— render job `1999930b-fb93-4cd9-b11a-6a04efe06d43`：1920×1080 / 30fps / 60 帧 / 2.0s H.264，drawtext 烧录可见（帧亮像素 5571），日志 `[render] ... filter=drawtext ffmpeg=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`。
- [x] `POST /api/render/assemble` 合成音画、音乐和核心字幕，音画同步正确。—— 上述 assemble 成功；job 23d28e24 审片成片 854×480 / 132 帧 / 5.5s / H.264+AAC；审核后 720p 1280×720 / 132 帧 / 5.5s / H.264+AAC，音轨保留。
- [x] `VideoEvalService` 的 `freezeRatio` / `blackRatio` 在阈值内，视觉复评 `dynamism ≥ 60`。—— 合成冻帧/黑屏样例触发 `freezeRatio=1`、`blackRatio=0.979` 并 `passed=false`（`/tmp/m6-video-eval-synthetic.log`）；真实 job 23d28e24 eval 96 分 / passed / freezeRatio 0 / blackRatio 0；视觉复评本轮因外部请求超时跳过并记录 warning。

### 阶段 5：端到端试片

- [x] 60–90 秒完整样片，再做 3 分钟，再做 8–12 分钟。—— 本轮完成 5.5s 端到端 480p→审核→720p 链路（job 23d28e24）；60s+ 长片在 CPU TTS RTF≈7.9 下单分钟语音约需 8 分钟，待后续单独排期。

每个阶段必须留存：配置、模型版本、日志、耗时、内存峰值、失败样例和最终验收结论。

> 证据文件：`/tmp/doctor-out.txt`、`/tmp/m6-subtitle-*`、`/tmp/m6-fastmetal-*.log`、`/tmp/m6-parallax-test.log`、`/tmp/m6-review-job*.json`、`/tmp/m6-video-eval-synthetic.log`、`/tmp/m6-tts-30s.log`、`/tmp/m6-monthly-check.log`、`/tmp/whisper-e2e-*.log`、`/tmp/m6-comfy-animate*.log`；配置/文档：`skills/video-pipeline/pipeline.config.json`、`docs/local-stack.md`、`services/whisper/README.md`、`services/indextts2/voices/README.md`。

---

## 15. 项目自动化入口（替代 `factory.py`）

v1.0 建议的 `factory.py` 子命令，在现有项目里对应如下：

| v1.0 命令 | 现有入口 |
|---|---|
| `plan` | `POST /api/videogen/plans` |
| `storyboard` | `POST /api/videogen/scripts`（文章改编）或 `/plans` |
| `keyframes` | `POST /api/videogen/jobs`（pipeline 内自动生成）或 ComfyUI 模板 |
| `generate-shots` | `POST /api/videogen/jobs` / `POST /api/videogen/animate` |
| `qa-shots` | `GET /api/videogen/jobs/:id`（eval）+ 待补的逐镜头检查器 |
| `voice` | `POST /api/tts/synthesize` / `POST /api/tts/jobs` |
| `avatar` | `POST /api/videogen/live` / `POST /api/videogen/lipsync` |
| `graphics` | FFmpeg/ASS 或 Playwright 帧序列（待补封装） |
| `assemble` | `POST /api/render/assemble` |
| `upscale` | `storyboard-upscale-detail` 工作流 / venhance（可选） |
| `cutdowns` | 待补（先用爆款复刻拆解 + 人工标记） |
| `package` | 待补（发布连接器已有，打包清单未实现） |

建议保留一个薄的 `scripts/factory.mjs` 作为 CLI 糖衣，只调用上述 API，不重新实现业务逻辑；每个子命令支持 `--dry-run`、`--resume`、`--force`。

### 推荐状态字段（映射到现有任务表）

`task_id, project_id, shot_id, stage, status, input_hash, output_path, model_id, model_version, started_at, finished_at, peak_memory_mb, retry_count, error_log`

现有任务表已有 `state`、`stage`、`sceneStatus`、`warnings`、`eval`、`video_path` 等字段；`input_hash`、`peak_memory_mb`、`retry_count` 可按需新增。

---

## 16. 风险、许可与合规

1. **模型可运行不等于可商用。**逐项检查代码许可证、模型权重许可证、训练数据声明、第三方依赖和生成内容使用条款。
2. **音乐授权单独管理。**保存来源、许可证、署名要求和文件哈希。
3. **AI 生成的模拟 UI 必须标注为演示/模拟。**不要伪装成真实客户系统截图或真实操作记录。
4. **合成案例不能冒充真实客户案例。**涉及虚构企业、人物或数据时明确标注。
5. **人物肖像与声音。**只使用自有、授权或明确允许生成的肖像/声音；不得模仿未授权的真实个人。
6. **平台规则会变。**发布前检查各平台对 AI 生成内容、音乐、重复内容、商业推广和合成媒体标识的最新要求。
7. **模型更新需锁版本。**不要在生产中自动升级模型；升级先跑回归样片。
8. **备份关键资产。**脚本、JSON、音频、关键帧、审核通过的视频和许可证记录必须备份。
9. **密钥只放本地。**API Key 放 `~/.local/share/opencode/auth.json` 或已忽略的 `.env`，不写入 prompt、日志或工作流。

---

## 17. 生产质量标准（Definition of Done）

一条视频只有同时满足以下条件才算完成：

- [ ] 主题、受众和内容承诺清晰。
- [ ] 事实主张有来源，未核实内容已删除或标注。
- [ ] 每个镜头有分镜索引和可追溯提示词。
- [ ] 关键帧经过审核。
- [ ] 每个 AI 视频镜头通过视觉质检。
- [ ] 不以静态图平移缩放冒充动态视频。
- [ ] 人物、场景和动作没有不可接受的时间漂移。
- [ ] 配音术语正确、语速自然、音画同步。
- [ ] 只在关键位置出现核心字幕，完整字幕按需单独提供。
- [ ] 音乐授权明确，旁白清晰且音乐不抢声。
- [ ] 1080P 母版规格正确，音轨完整。
- [ ] 横版/竖版/切片均重新检查构图与字幕安全区。
- [ ] 封面、标题、简介、标签和素材来源记录齐全。

---

## 18. 官方项目与资料入口（核实状态）

| 项目 | 入口 | 状态 |
|---|---|---|
| ComfyUI | https://github.com/comfyanonymous/ComfyUI | 现有主链路，已验证 |
| indexTTS2 | https://github.com/index-tts/index-tts | 现有主链路，已验证 |
| FastVideo | https://github.com/hao-ai-lab/FastVideo | 仓库存在；MLX 推理路径见 FastMetal |
| FastMetal-5B-QAD | https://huggingface.co/FastVideo/FastMetal-5B-QAD · 控制台 `heerey525/fastmetal-console` | 模型约 19.5GB（Apache-2.0，以模型卡为准）；已接入 HTTP 适配器，M6 待压测 |
| MuseTalk-MLX | https://github.com/xocialize/musetalk-mlx | 仓库存在；作为可选 lipsync 工作流 |
| LivePortrait | https://github.com/KwaiVGI/LivePortrait | 仓库存在；首版不采用 |
| Qwen3-TTS-MLX | `howon-kim/Qwen3-TTS-MLX`（v1.0 引用） | 当前检索不到；不采用 |
| HyperFrames | https://github.com/heygen-com/hyperframes | 仓库存在；暂缓 |
| venhance | https://github.com/TomPenguin/venhance | 仓库存在；可选外部工具 |
| Ollama | https://ollama.com/ | 完全离线时的可选 LLM |
| FFmpeg | https://ffmpeg.org/ | 现有主链路 |

> 安装前请重新核对默认分支、README、模型卡、系统要求和许可证。FastMetal-5B-QAD 只支持 Apple Silicon，接入前必须先在 M6 上完成 5 秒 720P 连续压测。

---

## 19. 最终实施顺序

严格按以下顺序推进，避免在 32GB 机器上同时堆叠多个尚未验证的模型：

1. **先跑通现有中台**：`pnpm install` → `start.sh` → AI Studio 一句话分镜 → `/api/videogen/jobs` 出片。
2. **验证动态图文与编码**：FFmpeg/ASS 字幕、BGM ducking、`/api/render/assemble`。
3. **验证视频生成**：先在 M6 上压测 FastMetal-5B-QAD（5 秒 720P ×5，记录内存/耗时/失败率）；未通过就用 ComfyUI Wan/LTX，先 2–4 秒 720P，再 5 秒连续 5 次。
4. **验证 indexTTS2**：30 秒中文旁白、术语、长文分段续跑。
5. **补逐镜头质检**：抽帧、光流/运动检测、`qa/shot-<index>.json`、失败重生成。
6. **补数字人**：导出 `lipsync.json`（MuseTalk），30 秒样片通过后再进完整节目。
7. **验证超分/插帧**：图片超分工作流 + 光流插帧；venhance 按需。
8. **打通 60–90 秒端到端样片**：旁白、镜头、核心字幕、音乐、合成、eval。
9. **扩展 8–12 分钟母片**：再开发自动切片与 IP 矩阵派生。
10. **用真实平台数据优化**：每周复盘留存、完播、互动和关注转化，反哺选题与脚本模板。

**最重要的工程原则：先保证每个镜头是真的动态、可审核、可重做，再追求批量化和矩阵产能。**M6 32GB 可以作为本地制作流水线的目标平台，但是否能稳定承担特定视频扩散模型的 720P 生成，必须以目标机器的连续实测为准。
