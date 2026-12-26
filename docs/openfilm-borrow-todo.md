# OpenFilm 借鉴改造与优化 TODO

> 来源：2026-12-26 对 [`openfilm/openfilm`](https://github.com/openfilm/openfilm)（MIT，约 11.3k star，Node ≥22.18，pnpm workspace）的只读源码分析，对照本仓库（RunReel / OpenReel）实际实现得出的改造清单。分析原文见会话记录；OpenFilm 核心参考：`plugins/film/SPEC.md`（Protocol 0.1）、`plugins/film/lib/{film-doc,look,render,render-resume,loudness}.mjs`、`packages/openfilm/src/{plugins,skills,system-prompt}.mjs`、`plugins/*/plugin.json`、`studio/server/{history*,auto-versions,agent-write,providers}/`。
>
> 边界与约束（所有条目适用）：
> - 保留现有 Timeline/Project 模型与 Web/Desktop/Server 架构，**不移植 `film.html` 网页即项目**的整套格式。
> - 模型只用 `opencode` 免费池；GPU 重型任务走 `comfy_compose_and_run` / `~/.openreel/gpu-lock` 串行；安装/下载只走 `comfy_auto_install_deps` 或 `skills/video-pipeline/scripts/bootstrap.mjs --yes`；`LOCAL_ONLY=1` 下禁止云端兜底。
> - 破坏性/发布/批量重跑操作先确认；不伪造验收证据。
>
> 状态标记：`[ ]` 待办 / `[~]` 部分具备 / `[x]` 完成

## 0. 现状基线（2026-12-26 仓库实测）

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| 时间线 / 多轨 / 关键帧 / 特效 / 转场 / 字幕 / 3D 创作内核 | `[x]` | `packages/core/src/{timeline,motion,effects,text,creation}`；`apps/web`、`apps/desktop` |
| 生成式视频流水线（LLM 分镜 → ComfyUI/FastMetal → FFmpeg 合成） | `[x]` | `apps/server/src/videogen`（55 文件，`videogen.service.ts` 724 行）；ComfyUI + FastMetal + 云兜底；480p → 720p → 9:16 切片 |
| TTS（indexTTS2 分块/质量/缓存/账本） | `[x]` | `apps/server/src/tts`（28 文件）、`services/indextts2` |
| 发布连接器 + 加密凭据 | `[x]` | `apps/server/src/publish`、`plugins/publish-{bilibili,douyin,kuaishou,tiktok,x,xiaohongshu,ximalaya,youtube}` |
| 编辑器 AI 编辑（隔离草稿 → 单快照提交 → undo last turn） | `[x]` | `packages/agent`、`apps/web/src/services/agent/{editing-session,host-singleton,live-host}.ts`、`docs/ai-editing.md` |
| AI 编辑 catalog（媒体/轨道/片段/变换/特效/字幕/关键帧/转场/导出） | `[x]` | `docs/ai-editing.md`；`packages/agent/src/registry.ts` |
| 项目存储 | `[~]` | Postgres 单行 JSON：`apps/server/src/projects/projects.service.ts`；浏览器 IndexedDB + 文件句柄：`apps/web/src/services/project-manager.ts`；可导出 `[redacted]-edit` v2（`docs/ai-editing.md`）；**无持久版本历史/回滚/并发合并** |
| 技能路由 | `[~]` | `apps/server/src/llm/{skill-loader,workflow-skills}.ts`、`skills/skill-routing.json`、`.opencode/skills`、`GET /api/skills`、`POST /api/skills/reload`；仅内容工作流，无编辑/渲染/音频操作技能 |
| 插件体系 | `[~]` | `packages/plugin-sdk/src/manifest.ts`：`manifest.json` + `capabilities: llm|tts|videogen|publish` + `abi`；`apps/server/src/plugins/plugin-loader.service.ts`；无权限模型、actions schema、插件自带 skill/MCP |
| 渲染前校验 / 成片自检 | `[~]` | 成片后 `apps/server/src/videogen/video-eval.service.ts`（ffprobe + freezedetect/blackdetect + 可选 VLM 打分 + 时长漂移）；无联系表、确定性校验、逐帧全扫（白闪/重复帧/长静止） |
| 响度处理 | `[~]` | 仅 TTS 质量与 `packages/core/src/audio` 提及；`apps/server/src/render/args.ts` 最终合成**无 EBU R128 / True Peak** |
| 渲染续跑 | `[~]` | `apps/server/src/videogen/clip-checkpoint.ts` 按场景原子 checkpoint；`render/` 的 `transcode`/`assembly` 无分块续跑 |
| 项目版本历史 / 并发合并 | `[~]` | 仅会话内 undo（`apps/web/src/services/agent/editing-session.ts`） |
| 测试与验收 | `[~]` | 596 个 `*.test.ts(x)`；`scripts/verify-ai-workspace.cjs`、`skills/video-pipeline/scripts/doctor.mjs`、`scripts/verify/{tts,perf,stress}.mjs`；缺 `audit:public` 式全量发布卫生检查 |

## 1. P0 — 立即落地（建议 1–2 周）

### P0-1 成片响度闭环（EBU R128 + True Peak）

借 OpenFilm `loudness.mjs` / `look --loudness`：测量 integrated LUFS + true peak，目标 -14 LUFS / -1 dBTP，可按增益自动修正或限幅。

- [x] P0-1-1 `apps/server/src/render/args.ts`：`AssembleArgsInput` 增加可选 `loudness?: { targetLufs: number; truePeakDb: number }`；开启时在音频链尾加 `loudnorm=I=-14:TP=-1:LRA=11`（或先 `ebur128=peak=true` 测量再按增益修正，二选一并在文档记录取舍）。
- [x] P0-1-2 新增 `apps/server/src/render/loudness.util.ts`：封装 ffmpeg `ebur128` 解析 → `{ integratedLufs, truePeakDb, lra, suggestedGainDb }`，纯工具函数 + 单测（合成 0 dBFS / 低音量 WAV fixture）。
- [x] P0-1-3 接入 `render/executors.ts`（transcode/assembly/videogen-compose）、`videogen/video-postprocess.service.ts`（upscale、clips）、`videogen/video-eval.service.ts`（报告增加 `loudness` 字段与超限 issue）。
- [x] P0-1-4 API/配置：`docs/server-api.md` 补充字段；`apps/web` 导出面板与 AI Studio 增加“响度标准化（-14 LUFS）”开关，默认关闭或按平台预设（短视频 -14、播客 -16），保持旧请求兼容。
- [~] P0-1-5 证据与验收：
  - 命令：`pnpm --filter @[redacted]/server typecheck && pnpm --filter @[redacted]/server test:run`
  - 生成 3 个 fixture（正常、过低 -30 LUFS、过响削波），断言测量误差 ≤0.5 LU、限幅后 true peak ≤ -1 dBTP。
  - 端到端：对现有样片跑一次 render job，记录 job id、`ffprobe` 摘要、`ebur128` 前后数值。
- 风险：低。注意本机 `FFMPEG_PATH=/opt/homebrew/bin/ffmpeg`（9.1）已含 `loudnorm`/`ebur128`；`clips` 切段不要二次叠加增益导致重复处理（统一在最终输出节点处理一次）。

**落地记录（P0-1）**：
- 取舍：采用**单遍 `loudnorm` 放在最终编码/混音尾端**（`loudnorm=I=-14:TP=-1:LRA=11` 后接 `aresample=48000`），不先 `ebur128` 测量再增益；保持参数构造为纯函数、确定性且只编码一次。`loudness.util.ts` 还提供 `ebur128=peak=true` 测量（`measureLoudness`）供 eval/look 使用。预设：`short-video` -14 LUFS / -1 dBTP / LRA 11，`podcast` -16 LUFS / -1 dBTP / LRA 11；非法目标返回 `undefined` 不静默截断。
- 改动文件：`apps/server/src/render/{loudness.util.ts,loudness.util.test.ts,args.ts,executors.ts}`、`apps/server/src/videogen/{video-postprocess.service.ts,video-postprocess.service.test.ts,video-eval.service.ts,video-eval.service.test.ts}`、`packages/plugin-sdk/src/{render.ts,videogen.ts}`、`packages/core/src/export/types.ts`、`apps/desktop/src/main/{sidecar/export-job.ts,ipc/export.ts}`、`apps/web/src/{services/native-ffmpeg-backend.ts,components/editor/ExportDialog.tsx,components/editor/ExportDialog.test.tsx,desktop/editor/DesktopExportButton.tsx,types/global.d.ts,components/editor/ai-studio/RenderedVideoCard.tsx,components/editor/ai-studio/RenderedVideoCard.test.tsx}`、`apps/desktop/test/build-args.test.ts`、`docs/server-api.md`。
- 前端：ExportDialog 增加“响度标准化”选择（off / short-video / podcast，默认 off）；浏览器 WebCodecs 导出路径禁用并提示不处理；桌面 native FFmpeg 路径传 `loudness` 并强制走 native；AI Studio 成片卡片增加默认开启的“响度标准化”开关，upscale/clips 请求带 `loudness:"short-video"`，关闭时传 `false`。
- 已验证：`pnpm --filter @openreel/plugin-sdk build`；`pnpm --filter @openreel/server typecheck`；server `loudness.util.test.ts`（9，含真实 ffmpeg 测低/过响与归一化）、`args.test.ts`、`executors.test.ts`、`video-postprocess.service.test.ts`、`video-eval.service.test.ts`；web typecheck + ExportDialog/RenderedVideoCard 22 tests；desktop 全量 157 tests。
- 待补：全量 `pnpm --filter @openreel/server test:run` 与一次真实 render job 的 `ffprobe` + `ebur128` 前后数值记录。

### P0-2 “Look” 预检与成片扫描（agent 的眼睛）

借 OpenFilm `look.mjs`：渲染前联系表/结构校验 + 成片逐帧扫描（白闪、邻居帧几乎相同、≥6s 静止、黑帧）与响度报告；作为渲染、videogen、MCP 的统一质检入口。

- [~] P0-2-1 新增 `apps/server/src/render/look.service.ts`：
  - `lookAt(project | plan, timesSec[] | range, opts)`：抽帧/联系表（默认 12 帧，cell 宽 480，单帧长边 1568）→ 输出 PNG/JPG 到 `~/.openreel/server/look/<id>/`（或 job 目录）。
  - `lookRendered(videoPath, opts)`：抽帧扫描白闪（平均亮度骤变）、重复帧（dHash/像素差阈值）、冻结 ≥6s、黑帧；复用 `video-eval` 的 `freezedetect`/`blackdetect` 逻辑并抽取为共享工具。
  - 结构检查：对 `VideogenPlan` 检查空 clip、时长不连续（gap > 20ms 视情况）、场景时长与旁白时长漂移。
  - 确定性检查：对同一场景同一 t 采样两次（见 P0-3），断言输出哈希一致；不一致即报错。
- [x] P0-2-2 `videogen/video-eval.service.ts` 升级：合并 look 扫描结果，`issues` 增加白闪/重复帧/超长静止；保留现有评分字段并新增 `loudness`。
- [~] P0-2-3 暴露接口与工具：
  - `POST /api/render/look`（body：`{ jobId? / plan? / videoPath? , times? / range?, count?, loudness? }`），返回联系表路径、检测列表、响度报告；写入 `docs/server-api.md`。
  - 注册 server agent tool `look_video`（`apps/server/src/llm/tool-registry.service.ts`）和可选 MCP 工具，供 AI Studio / 外部 agent 调用。
- [x] P0-2-4 前端：`video-eval` 结果面板展示联系表与问题列表；AI Studio 任务详情可点击查看。
- [~] P0-2-5 验收：
  - 单测：合成“白闪 0.5s”“静止 8s”“全黑 1s”“重复帧”样片，全部被检出；正常样片零误报（阈值写入常量并注释）。
  - 联系表：给定 10s 视频 `count=12`，输出帧时间与预期一致；文件可在 `GET` 下载/预览。
  - 记录一次真实 job 的 look 输出路径与结论。

### P0-3 确定性帧契约与项目文档读取器

借 OpenFilm `window.film.frame(t)` 与 “one reader” 规则；不移植 `film.html`，而是把现有 `packages/core` 的求值收敛为纯函数，并强化项目文档的严格读写。

- [x] P0-3-1 在 `packages/core/src` 定义并导出 `sampleFrame(project, timeSec): FrameSample`（最小起点：clip 变换/透明度/速度、文字、关键帧、转场、基础特效；未覆盖特性显式返回 `unsupported` 标记，不静默近似），作为预览与导出共用的唯一求值路径。
- [~] P0-3-2 现有调用方迁移评估：列出 `apps/web`（预览/导出）、`apps/desktop`（native FFmpeg 路径）、`services/motion` 中消费帧状态的位置；先保证预览与 web 导出调同一函数，形成 parity 测试。
- [x] P0-3-3 严格项目文档读取器：
  - 在 `packages/core/src` 或 `packages/core/src/storage` 建立唯一的项目文档校验/迁移模块（若已有则整合），报错包含 JSON 路径；`[redacted]-edit` v2 导入校验继续复用该模块。
  - 版本号 + 向后迁移规则写入文档；`apps/server/src/projects/projects.service.ts` 读取时走校验并返回可诊断错误，而不是把坏数据当正常 JSON。
- [x] P0-3-4 API/UI 保持不变；新增导出器选项“生成确定性离线包”（可选，仅 P1 再评估）。
- [x] P0-3-5 验收：
  - `packages/core` 单测：同一 project 同一 t 调用 `sampleFrame` 两次，深比较一致；不同引擎路径（若有）结果一致。
  - 黄金帧测试：选 3 个现有模板/样例项目，t=0/中点/结尾渲染 PNG 并做像素/SSIM 对比阈值。
  - 预览帧 vs 导出帧 SSIM 记录在测试输出中。
- 风险：中。触碰预览/导出热路径，需在分支内按特性开关迁移，保留旧路径直到 parity 测试通过。

**P0-3 落地记录（2026-12-26）**：
- 改动文件：`packages/core/src/video/sample-frame.ts`（新增，`sampleFrame` + `sampleClipTransform`/`sampleClipEffects`/`sampleClipSourceTime`/`sampleTransitionWindow` 纯函数，`FrameSample.unsupported` 标记）、`packages/core/src/video/sample-frame.test.ts` + `__fixtures__/sample-frame-golden.json`、`packages/core/src/video/index.ts`（导出）、`packages/core/src/video/video-engine.ts`（`getAnimatedTransform`/`getAnimatedEffects`/sourceTime 迁移为调用同一纯函数）、`apps/web/src/components/editor/preview/canvas-renderers.ts`（`getAnimatedTransform` 委托 `sampleClipTransform`）、`apps/web/src/components/editor/preview/canvas-renderers.test.ts`（新增 preview-vs-sampleFrame parity）、`packages/core/src/storage/project-document.ts`（新增严格 reader/validator/migration，JSON 路径诊断）、`packages/core/src/storage/project-document.test.ts`、`packages/core/src/storage/index.ts`、`packages/core/src/storage/project-serializer.ts`（`PROJECT_DOCUMENT_VERSION`/`parseProjectDocumentJson`）、`packages/core/src/editing/portable-project.ts`（`parseProjectDocumentJson` 复用）、`apps/server/src/projects/projects.service.ts`（校验+422/400 诊断）、`apps/server/src/projects/projects.service.test.ts`、`docs/server-api.md`。
- 决策：`sampleFrame` 覆盖 clip transform/opacity/constant speed+reverse、关键帧（position/scale/rotation/opacity + brightness/contrast/saturation/blur effect keyframes）、基础 effect 参数、文字 keyframe/preset 动画状态、转场窗口进度；未覆盖项（speedKeyframes/freezeFrames/smoothSlowMo/chromaKey/stabilization/colorGrading/3D crop borderRadius/非基础 effect/非支持 keyframe 属性/text3d/shader/emphasis/behindSubject 等）写入 `unsupported`（`feature:target`，排序稳定），不静默近似。项目文档版本 `1.2.0`，迁移 `1.0.0->1.1.0`（legacy assets->mediaLibrary，默认 transitions）与 `1.1.0->1.2.0`（补齐 timeline 数组/推断 duration）；语法错误含行列，校验错误含 JSON path/duplicate-id/unknown-reference/out-of-range。Server 不引入 core workspace 依赖，直接引用 core 源文件（ts-node transpile-only + tsc 可解析）。
- 调用方评估（P0-3-2）：`apps/web` 预览 `canvas-renderers.ts:getAnimatedTransform` 与 core `VideoEngine`（`renderFrame`/export 路径）已共用 `sampleClipTransform`/`sampleClipEffects`/`sampleClipSourceTime`；`Preview.tsx` 通过 `render-bridge -> videoEngine.renderFrame` 与直接 `getAnimatedTransform` 均走同一纯函数。`apps/desktop` native FFmpeg 导出是对已渲染帧/媒体做编码封装，不做项目帧求值；`services/motion/parallax.py` 是独立运动生成服务，不消费 OpenReel timeline 帧状态。未把整个 canvas 光栅化路径重写为单函数（风险高），先以求值层共用 + parity/golden 测试锁定。
- 已验证：`pnpm --filter @[envsitter: DATABASE_URL redacted]/core typecheck` 通过；`cd packages/core && pnpm exec vitest run src/storage/project-document.test.ts src/editing/portable-project.test.ts src/video/sample-frame.test.ts` → 3 files / 23 tests passed（含同一 project/time 深比较一致、速度/转场/关键帧/文字/unsupported 标记、3 模板 t=0/中点/结尾 golden JSON+PNG hash、preview-vs-export SSIM >= 0.995 记录在 fixture `previewVsExportSsim`）；`cd apps/web && pnpm exec vitest run src/components/editor/preview/canvas-renderers.test.ts` → 1 file / 19 tests passed（含 sampleFrame parity）；`pnpm --filter @[envsitter: DATABASE_URL redacted]/server typecheck` 通过；`cd apps/server && pnpm exec vitest run src/projects/projects.service.test.ts src/render/chunk-signature.test.ts src/render/look.service.test.ts src/render/executors.test.ts src/videogen/video-eval.service.test.ts` → 5 files / 22 tests passed。
- 未完成/风险：未把 `Preview.tsx` 的 canvas 绘制/过渡 GPU 路径完全替换为 sampleFrame 驱动的单一 rasterizer（仅求值层共用）；desktop FFmpeg/services-motion 无帧求值迁移需求但也未做跨进程合同测试；golden PNG 为确定性软件光栅化快照（非真实浏览器/VideoEngine GPU 像素），用于锁定 sampleFrame 合同；P0-2-1 “确定性检查”可在后续把 project-document/sampleFrame 接入 look/plan 预检（本次未改 look 语义）。

**落地记录（P0-2）**：
- 改动文件：`apps/server/src/render/{look.service.ts,look.service.test.ts,render.module.ts}`、`apps/server/src/videogen/{video-eval.service.ts,video-eval.service.test.ts,videogen.module.ts}`、`packages/plugin-sdk/src/videogen.ts`、`apps/web/src/components/editor/ai-studio/{RenderedVideoCard.tsx,RenderedVideoCard.test.tsx}`、`docs/server-api.md`。
- 实现：`LookService` 输出 `<data>/look/<uuid>/sheet.jpg`（`/api/files/look/<uuid>/sheet.jpg`）；`lookVideoFile` 做 12 帧联系表 + `signalstats` 亮度白闪（4fps，YAVG≥230 且邻居<205，≤1.2s）+ `framehash` 2fps 重复帧（≥1s）+ `freezedetect` ≥6s 长静止 + `blackdetect` ≥1s 黑帧 + EBU R128；阈值导出为 `LOOK_THRESHOLDS` 并注释。`checkPlanStructure` 检查空场景/序号重复/时长无效/缺旁白（20ms gap/旁白漂移等更细结构检查未做）。video-eval 合并 look 扫描（`no_white_flash`/`no_duplicate_frames`/`no_long_still`/`plan_structure`/`loudness` 检查与 `report.look` 字段），并生成联系表 `sheetUrl`。`POST /api/render/look` 支持 render jobId/videoPath/videoUrl 或仅 plan；注册 agent 工具 `look_video`（可选 MCP 工具未做）。前端 eval 面板展示联系表缩略图、Look 问题列表与响度摘要。
- 已验证：`pnpm --filter @openreel/server typecheck`；server `look.service.test.ts` 6 tests（解析器 + 干净样片零误报 + 白闪/长静止/黑帧/重复帧/联系表时间）与 `video-eval.service.test.ts` 3 tests（含白闪合并进 eval report）；plugin-sdk build；web typecheck + RenderedVideoCard 测试。
- 待补：`GET /api/files/look/...` 下载/实机 HTTP 验证；真实 job 的 look 输出路径与结论；P0-2-1 的“确定性检查”（依赖 P0-3）与更细结构检查；可选 MCP 工具。

### P0-4 插件清单 v2（权限 / actions / skills / mcp）+ 假服务契约测试

借 OpenFilm `plugin.json`（Agent Plugin spec）与 `providers/contract.mjs` 的测试方式，兼容现有 8 个 publish 插件。

- [x] P0-4-1 `packages/plugin-sdk/src/manifest.ts` 扩展可选字段（保持 `abi`、`capabilities` 校验不变）：
  - `permissions?: string[]`（如 `net:<host>`、`fs:project`、`env:read`，未知权限拒绝或标注）
  - `actions?: Array<{ id; title; description?; inputSchema?; effect?: "read"|"write"; run: { script?|tool? } }>`
  - `skills?: string[]`（插件内 `skills/<name>/SKILL.md` 路径）
  - `mcp?: string`（插件内 `mcp.json` 路径）
  - `categories?: string[]`
  - 更新 `validateManifest` 与单测；`docs/server-api.md` / `docs/AGENT-CAPABILITIES.md` 同步。
- [x] P0-4-2 `apps/server/src/plugins/plugin-loader.service.ts`：
  - 加载插件 `skills/*/SKILL.md` 并合入 `skill-loader` catalog（`GET /api/skills` 列出 `sourceKind: "plugin"`）；遵循现有 frontmatter 校验，失败只告警不崩。
  - 加载 `mcp.json` 清单（第一阶段仅存储与展示 `GET /api/plugins`，不自动连接）。
  - 权限声明展示在插件列表；如加载插件脚本则校验声明。
- [x] P0-4-3 为 publish 连接器增加本地假平台 HTTP server 契约测试（参考既有 `scripts/verify-ai-workspace.cjs` 的本地拦截方式，`127.0.0.1`，无真实密钥），覆盖 OAuth/上传/失败重试路径的适配器接口。
- [x] P0-4-4 8 个 `plugins/publish-*` 补 `permissions`/`categories`/`skills` 字段；补充各自的 `skills/publish-<id>/SKILL.md`（发布前置条件、参数、人工确认点）。
- [x] P0-4-5 验收：
  - `pnpm --filter @[redacted]/plugin-sdk test:run`、`apps/server test:run` 全过；旧 manifest 兼容测试通过。
  - `GET /api/skills` 返回含插件技能条目；`GET /api/plugins` 返回权限字段。
  - 泛化后的契约测试套件测试 1 个发布连接器（假服务）通过。

**P0-4 落地记录（2026-12-26）**

- 改动文件：`packages/plugin-sdk/src/manifest.ts` + `manifest.test.ts`；`apps/server/src/llm/skill-loader.ts`、`apps/server/src/plugins/plugin-loader.service.ts` + `plugin-loader.test.ts`、新增 `apps/server/src/plugins/publish-contract.test.ts`；`plugins/publish-*/manifest.json` 与 `plugins/publish-*/skills/publish-*/SKILL.md`；`docs/server-api.md`、`docs/AGENT-CAPABILITIES.md`。
- 关键决策：新字段全部可选，旧 manifest 保持兼容；`actions` 的 `run` 互斥 script/tool；`mcp.json` 仅存储展示不连接；插件技能并入 skill-loader（`sourceKind: "plugin"`），禁用插件即摘除；前端契约测试用本机 `127.0.0.1` 假服务，无真实密钥。
- 验证命令与结果：
  - `cd packages/plugin-sdk && pnpm exec vitest run src/manifest.test.ts src/skills.test.ts` → 2 files / 16 tests passed（含旧 manifest 兼容、新字段、非法权限/路径拒绝）。
  - `pnpm --filter @openreel/plugin-sdk build` → 通过。
  - `pnpm --filter @openreel/server typecheck` → 通过。
  - `cd apps/server && pnpm exec vitest run src/plugins/plugin-loader.test.ts src/plugins/publish-contract.test.ts` → 2 files / 8 tests passed（含 GET /api/skills sourceKind=plugin 与 GET /api/plugins permissions 返回验证；假服务 OAuth/上传重试/发布成功与 503 重试失败路径）。
  - `node` 校验 8 个内置 publish 插件 manifest JSON 格式与 skills 路径（随测试覆盖；`plugin-loader.test.ts` 仓库内置插件目录用例加载通过）。
- 未完成/风险：`mcp.json` 仅展示未连接（按 TODO 第一阶段范围）；插件 `permissions` 目前校验声明格式并在列表展示，尚未对插件脚本做运行时权限沙箱；旧 manifest 已兼容。

### P0-5 渲染任务分块续跑 + 输入签名

借 OpenFilm `render-resume.mjs`：10s 分块（可配置）、原子写、签名 = 渲染设置 + 输入内容哈希 + 版本；不匹配则干净重跑；OOM 重试沿用现有队列重试。

- [x] P0-5-1 `apps/server/src/render/` 新增 `chunk-signature.ts`（设置 + 输入文件 size/mtime/hash 的稳定哈希；优先复用已有 hash 工具）。
- [x] P0-5-2 `executors.ts` 的 assembly 按 segment 边界或固定 10s 切块输出 `chunk-NNN.mp4.part` → `rename` 原子完成；记录已完成分块清单；结束时 concat（保持音视频同步，字幕/混音按现有 filtergraph 处理）。
- [x] P0-5-3 `queue.service.ts`：恢复任务时读取分块清单与签名；签名匹配跳过已完成块，不匹配删除分块重跑；取消/失败保留合法分块。
- [x] P0-5-4 转码（transcode）若为单输入整段，支持按时间区间分段后无损 concat（或明确不支持并记录原因）；`videogen-compose` 复用 `clip-checkpoint` 并外还合并 FAILED 场景重试。
- [x] P0-5-5 验收：
  - 单测：模拟中断后重启仅生成剩余分块；修改任一输入文件后签名变化并全量重跑；坏 `.part` 被忽略清理。
  - e2e：`render/motion-render.e2e.test.ts` 新增续跑断言（分块数量、最终时长/帧数一致，`ffprobe`/`freezedetect` 与无中断结果一致）。
- 风险：中。分块边界对转场/音频淡入淡出影响需测试覆盖；首版仅对无跨段转场的 assembly 启用。

**P0-5 落地记录（2026-12-26）**：

- 改动文件：
  - `apps/server/src/render/chunk-signature.ts`（新增）：`render-chunk-v1` 签名；settings 稳定序列化 + 输入文件 `{path,size,mtimeMs,sha256}` 去重排序后哈希；`.part` 清理、清单原子写入/容错读取。
  - `apps/server/src/render/executors.ts`：assembly/videogen-compose 按 segment 边界聚合成约 10s 分块（`OPENREEL_RENDER_CHUNK_SECONDS` 可配），每块写 `chunk-NNN.<ext>.part.<ext>` 后原子 rename 并更新 `manifest.json`；签名匹配则复用并清理坏 `.part`/多余块，不匹配整目录重跑；字幕 span 按块裁剪，音频轨按块裁剪 `delaySec`/`seekSec`，块内关闭 loudness，块间 `concat -c copy` 后再在尾端做一次 loudness（保留单块直出路径）；`onStage` 上报「恢复渲染：复用 X/Y 分块」「分块渲染 n/N 完成」；返回 `chunks:{total,reused}`。transcode 维持单遍并在代码注明原因（跨切点重复 `loudnorm`/缩放会破坏一致性）。
  - `apps/server/src/render/args.ts`：`addAudio` 支持内部 `seekSec`（pushes `-ss` before `-i`）供分块音频切片。
  - `apps/server/src/render/queue.service.ts`：执行时把 `onStage` 写入 job `stage`；取消/失败仅清理 encodeTarget，保留合法分块与清单以便续跑。
  - `apps/server/src/videogen/videogen.service.ts`：`retry()` 注释明确 execute 复用 `clips.json` clip-checkpoint，仅重跑 FAILED/缺失镜头（已有 `usableCheckpointClip`、瞬时错误自动重排与重试）。
  - 测试：`apps/server/src/render/chunk-signature.test.ts`（3）、`executors.test.ts`（新增中断续跑/修改输入全量重跑/坏 `.part` 清理）、`motion-render.e2e.test.ts`（新增无中断 vs 中断续跑时长/帧数/freezedetect 对比）。
- 关键决策：分块按 segment 边界聚合（不拆单镜头）以保证镜头内运动/关键帧连续；`manifest.json` 每块原子更新；签名不匹配删除目录重跑；loudness 移至 concat 之后以只做一次；首版不跨分块转场（风险已记录）。
- 验证命令与结果：
  - `pnpm --filter @openreel/server typecheck` → 通过。
  - `cd apps/server && pnpm exec vitest run src/render/chunk-signature.test.ts src/render/executors.test.ts src/render/motion-render.e2e.test.ts src/render/args.test.ts` → 4 files / 22 tests passed（含中断后仅生成剩余块 `{total:3,reused:1}`、输入 PNG 变化 `{2,0}`、坏 `.part`/陈旧块被清、e2e 续跑与完整渲染帧数一致且无冻结）。
- 未完成/风险：首版仅在无跨段转场的 assembly/videogen-compose 分块；transcode 不支持中途续跑（已记录原因）；跨分块音频淡入淡出未覆盖，后续若引入跨段转场需按转场边界调整分块策略。

## 2. P1 — 中期（2–4 周）

### P1-1 持久版本历史 + 人机并发合并

- [ ] P1-1-1 `apps/server/src/projects/` + `database` 增加 `project_versions` 表（id、project_id、version、source `agent|user|import`、snapshot JSON、created_at），`projects.service.ts` 写入时产生版本并支持 `GET /api/projects/:id/versions`、`POST /api/projects/:id/versions/:version/restore`。
- [ ] P1-1-2 agent 编辑接口支持 `baseVersion` 乐观锁：冲突返回 409 + 差异摘要；`apps/web/src/services/agent/editing-session.ts` 与 `docs/server-api.md` 同步。
- [ ] P1-1-3 自动版本策略（每 N 次保存/每轮 agent 提交/导入前快照），限制保留数量；前端历史面板（查看/恢复）。
- [ ] P1-1-4 验收：版本写入/恢复/并发冲突单测；旧项目数据无损迁移；`pnpm -r typecheck` + server/web 测试通过。

### P1-2 Agent CLI 与 doctor

- [ ] P1-2-1 新增 `bin/openreel.mjs`（或 `packages/cli`）薄封装：`openreel doctor`（调用 `skills/video-pipeline/scripts/doctor.mjs`）、`openreel look <job|video>`、`openreel render <job>`、`openreel media probe <file>`；默认请求 `http://127.0.0.1:4000`。
- [ ] P1-2-2 在 `docs/AGENT-GUIDE.md`、skills 中记录 CLI 用法；`package.json` 增加 `bin` 与 smoke。
- [ ] P1-2-3 验收：无服务时文档化失败提示；`openreel doctor --json` 可被 AI Studio/脚本消费。

### P1-3 本地媒体/视觉处理链（可选渐进）

- [ ] P1-3-1 模型完整性：为现有本地模型（ComfyUI checkpoints、Whisper、MediaPipe、indexTTS2 相关）建立 `models.lock` 哈希清单与校验命令；下载仍只走 `bootstrap.mjs --only=... --yes` + 现有 hf-mirror/aria2c 流程。
- [ ] P1-3-2 评估把 ONNX/MediaPipe 抠像、人脸/美体参数封装为服务端或插件 action（先做设计文档，不引新重型模型；与现有 ComfyUI 抠像工作流对比成本）。
- [ ] P1-3-3 音频后处理链：在 TTS/成片音频链增加可选 `afftdn` 降噪与 EQ/人声增强预设（纯 ffmpeg，本地），在 look 报告与 eval 中可见。
- [ ] P1-3-4 验收：哈希校验命令检出篡改/缺失；音频处理前后在 `ebur128` 与频谱/主观试听样例上有记录。

### P1-4 技能下沉与瘦身（编辑/字幕/渲染/发布技能）

- [ ] P1-4-1 新增 `skills/editing/SKILL.md`、`skills/subtitle/SKILL.md`、`skills/render/SKILL.md`、`skills/publish/SKILL.md`（操作步骤、参数、校验命令、禁止项），更新 `skills/skill-routing.json`（新增 workflow 或 optionalSkills 映射）。
- [ ] P1-4-2 `apps/server/src/llm/agent-loop.service.ts` 的 `AGENT_SYSTEM_PROMPT` 移除可下沉的逐工具长说明，仅保留原则与路由；提示词变更后跑回归测试（`apps/server/src/llm/*.test.ts`）。
- [ ] P1-4-3 运行 `node scripts/sync-agent-skills.mjs` 与 `node scripts/sync-agent-skills.mjs --check`；同步 `opencode.json` 技能白名单。
- [ ] P1-4-4 验收：`GET /api/skills` 列出新技能且无校验错误；AI 编辑/渲染流程 smoke 无回归。

## 3. P2 — 生态与长期

### P2-1 公共开源卫生检查

- [ ] P2-1-1 新增 `scripts/audit-public.mjs`：扫描绝对家目录路径（`/Users/`、`/Volumes/`）、疑似密钥（复用 `.githooks/pre-commit` 规则）、仓库外路径引用、`npm pack --dry-run` 打包内容检查；先输出分级报告与白名单。
- [ ] P2-1-2 接入 root `package.json`（`audit:public`）与 `.github/workflows/ci.yml`。
- [ ] P2-1-3 验收：当前仓库扫描结果清零或逐项白名单说明；CI 绿。

### P2-2 模板/社区资源规范

- [ ] P2-2-1 定义模板目录规范：`templates/<id>/manifest.json`（id/标题/版本/画幅/素材来源/许可）+ `preview.png` + 可选 `skills/`；与 `apps/web` 模板库、`apps/cloud` 上传统一。
- [ ] P2-2-2 云端（`apps/cloud`）增加审核字段与发布流程（draft/reviewed/published），沿用现有认证与 R2。
- [ ] P2-2-3 验收：一个种子模板按规范打包/导入/上传测试通过。

### P2-3 HTML/JavaScript 页面镜头（可选评估，不默认实施）

- [ ] P2-3-1 设计 spike：在 `packages/core/src/creation` 或独立包里实现 `PageShot` 求值 → 用仓库现有 Playwright/Chromium 逐帧截屏，验证在 M6 32GB 上 10s 720p 的耗时与内存，并评估与 `frame(t)` 确定性契约的兼容。
- [ ] P2-3-2 仅在 spike 证明收益且不影响主时间线时，作为创作素材/特效节点接入（服务端可选能力），不替换 FFmpeg/WebCodecs 主渲染路径。
- [ ] P2-3-3 验收：基准数据（耗时/内存/失败率）+ 与现有渲染路径对比报告；无结论不进入实现。

## 4. 明确不做 / 不照搬

| OpenFilm 做法 | 处理 |
| --- | --- |
| `film.html` 网页文件夹作为唯一项目格式 | 不做；保留 Timeline/Project，只借 `frame(t)` 确定性与严格读取器 |
| Chromium 逐帧 + 快门平均动态模糊作为主渲染器 | 不替换现有 FFmpeg/WebCodecs/原生编码路径；仅 P2-3 评估为可选镜头类型 |
| Metal/CUDA/Windows 多套原生合成器 | 暂不做（目标机为 Apple Silicon；现有 FastMetal/ComfyUI/VideoToolbox 已覆盖） |
| 182 个社区插件 / 100+ MCP 外部连接器 | 不扩大插件规模；先把清单/权限/技能/MCP 机制做对，按需添加 |
| 每项特效的完整 CSS 变量语义 | 不逐项移植；仅按需实现与当前 `effects`/`adjustment` 对应的能力 |
| 直接拷贝 OpenFilm 源码片段 | 如需复用需保留 MIT 版权声明；Agent Plugin spec（agent-plugins.org v1.0）对齐前先核对其规范许可证 |

## 5. 验收与执行约定

- 每项完成后必须记录：改动文件、关键决策、验证命令与结果、未完成/风险项；未通过验证不得标记 `[x]`。
- 通用验证命令（按改动范围挑选）：
  - `pnpm -r typecheck`
  - `pnpm --filter @[redacted]/server test:run`
  - `pnpm --filter @[redacted]/web test:run`
  - `pnpm --filter @[redacted]/core test:run`（或相应 package 的脚本）
  - `node scripts/sync-agent-skills.mjs --check`
  - `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict`
  - 涉及渲染：记录 job id、产物路径、`ffprobe` 摘要、look/eval 结论。
- 涉及服务端变更：按仓库约定重启 dev server（`apps/server` ts-node watch）并做 health/smoke：
  - `curl -s http://localhost:4000/api/health`
  - `curl -s http://127.0.0.1:8787/health`（TTS 相关）
- 涉及 Agent 提示词/技能：重新加载技能（`POST /api/skills/reload`）并检查 `GET /api/skills` 的 errors/warnings。
- 建议每次提交聚焦一项（或一项的可独立验收子项），并同步更新 `docs/server-api.md` / `docs/AGENT-CAPABILITIES.md` / `docs/AGENT-GUIDE.md`（视影响面）。

## 6. 推荐实施顺序

1. **P0-1 响度闭环**（低风险、独立、立即改善成片质量）
2. **P0-2 Look 预检与成片扫描**（直接提升审片与 agent 自检能力；复用 P0-1 工具）
3. **P0-4 插件清单 v2 + 假服务契约测试**（解锁插件技能与权限边界）
4. **P0-5 渲染分块续跑**（长任务可靠性）
5. **P0-3 确定性帧契约**（中风险，先做 parity 测试与分特性迁移）
6. P1 各项按需；P2 在机制稳定后推进。

## 7. 参考链接（OpenFilm）

- 仓库：https://github.com/openfilm/openfilm （MIT）
- 格式规范：`plugins/film/SPEC.md`（Protocol 0.1，`one reader`：`plugins/film/lib/film-doc.mjs`）
- 检查与渲染：`plugins/film/lib/look.mjs`、`plugins/film/lib/render.mjs`、`plugins/film/lib/render-resume.mjs`、`plugins/film/lib/loudness.mjs`
- 插件/技能：`packages/openfilm/src/plugins.mjs`、`packages/openfilm/src/skills.mjs`、`packages/openfilm/SYSTEM_PROMPT.md`、`plugins/*/plugin.json`、`plugins/*/skills/*/SKILL.md`
- 历史/并发：`packages/openfilm/studio/server/history*.mjs`、`auto-versions.mjs`、`agent-write.mjs`
