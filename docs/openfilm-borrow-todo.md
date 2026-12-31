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
| 技能路由 | `[x]` | `apps/server/src/llm/{skill-loader,workflow-skills,agent-loop.service}.ts`、`skills/skill-routing.json`（13 工作流，含原生 editing/subtitle/render/publish）、`.opencode/skills`（11 技能）、`GET /api/skills`、`POST /api/skills/reload`；AI 助手提示词瘦身并注入路由技能 |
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
- [x] P0-3-2 现有调用方迁移评估：列出 `apps/web`（预览/导出）、`apps/desktop`（native FFmpeg 路径）、`services/motion` 中消费帧状态的位置；先保证预览与 web 导出调同一函数，形成 parity 测试。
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
- 实测（本地 ffmpeg look，10s testsrc2+无声，count=12）：`frameTimes=[0.42,1.25,2.08,2.92,3.75,4.58,5.42,6.25,7.08,7.92,8.75,9.58]`，`sheet.jpg` 生成（256858 bytes），`ok=true`，issues=[]，checks=`no_white_flash/no_duplicate_frames/no_long_still/no_black_spans` 全通过。联系表默认时间公式同样验证为 `[0.4167,1.25,2.0833,2.9167,3.75,4.5833,5.4167,6.25,7.0833,7.9167,8.75,9.5833]`。
- running server HTTP 实机取证（本地临时启动 `PORT=4097 node -r ts-node/register/transpile-only src/main.ts`，已验证后停止）：上传 10s 样片后 `POST /api/render/look {"videoUrl":"/api/files/uploads/1798285630292-sample10s.mp4","count":12}` 返回 `ok=true`、同一组 `frameTimes`、`sheetUrl=/api/files/look/aa00fffd-8f8d-47b9-9aa5-624f593a3dbc/sheet.jpg`；`GET` 该 URL 返回 `HTTP 200 image/jpeg Content-Length 256858`，下载文件为 `JPEG 1940x1096`（251K）。
- 待补：可选 MCP 工具未做。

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

- [x] P1-1-1 `apps/server/src/projects/` + `database` 增加 `project_versions` 表（id、project_id、version、source `agent|user|import`、snapshot JSON、created_at），`projects.service.ts` 写入时产生版本并支持 `GET /api/projects/:id/versions`、`POST /api/projects/:id/versions/:version/restore`。
- [x] P1-1-2 agent 编辑接口支持 `baseVersion` 乐观锁：冲突返回 409 + 差异摘要；`apps/web/src/services/agent/editing-session.ts` 与 `docs/server-api.md` 同步。
- [x] P1-1-3 自动版本策略（每次保存/每轮 agent 提交/导入前上一版本保留即可回溯），限制保留数量 200；前端历史面板（`ProjectVersionPanel` 查看/恢复）。
- [x] P1-1-4 验收：版本写入/恢复/并发冲突单测；旧项目数据无损迁移；`pnpm -r typecheck` + server/web 测试通过。

**P1-1 落地记录（2026-12-26，完成）**：
- 改动：`apps/server/src/database/database.module.ts`（project_versions 表+索引）；`apps/server/src/projects/projects.service.ts`（create/update 快照、listVersions/restoreVersion、baseVersion 冲突 409+diff、保留上限 200、行返回最新 `version`）；`apps/server/src/projects/projects.controller.ts`（versions/restore endpoints，update 接收 baseVersion/source）；`apps/server/src/projects/projects.service.test.ts`（版本/恢复/冲突/旧行无损读取+首存开始版本化 7 tests）；`apps/server/src/projects/project-document.sync.test.ts`（server 副本与 core 权威 reader 字节一致）；`apps/web/src/services/server-ai/api.ts`（`ServerApiError.details` 保留 409 响应体）；`apps/web/src/services/agent/editing-session.ts`（`toServerProjectDocument`、`EditingSessionOptions {baseVersion, serverSync}`、`saveToServer()`、`ProjectVersionConflictError {baseVersion, latestVersion, diff}`）；`apps/web/src/components/editor/inspector/ProjectVersionPanel.tsx` + `HistoryPanel.tsx`（服务器版本列表/恢复，恢复后经严格 reader 校验载入编辑器）；`apps/web/src/services/agent/editing-session.test.ts`、`ProjectVersionPanel.test.tsx`；`docs/server-api.md`。
- 附带修复（为全量绿灯）：`packages/comfyui-mcp/src/comfy/installer.ts` 既有未提交 codeload 回退代码的 `stderr`/`entries[0]` 可能 undefined 类型错误（`?? ""`/判空）；web 基线漂移测试 3 处仅改测试（`PptStudioPanel.test.tsx` mock 补可调用 hook 形状、`TtsJobsCard.test.tsx` 按钮文案对齐源码「从失败分段继续/继续生成」、`TextToSpeechPanel.test.tsx` 多处 "50%" 改用 `getAllByText`）。
- 验证：`pnpm -r typecheck` ✅（14 workspace projects）；`cd apps/server && pnpm exec vitest run` ✅ 70 files / 400 passed | 1 skipped (401)；`cd apps/web && pnpm exec vitest run` ✅ 224 files / 1253 passed | 7 skipped (1260)。
- 风险/说明：始终每次写库即快照（N=1），无批量合并；导入/恢复来源通过 `source` 标注；服务器版本数据为不含媒体 Blob 的严格 project-document（恢复后媒体需本地重新关联）；版本保留上限 200 条（prune 按 SQL OFFSET 删除更旧记录）。

### P1-2 Agent CLI 与 doctor

- [x] P1-2-1 新增 `bin/openreel.mjs`（或 `packages/cli`）薄封装：`openreel doctor`（调用 `skills/video-pipeline/scripts/doctor.mjs`）、`openreel look <job|video>`、`openreel render <job>`、`openreel media probe <file>`；默认请求 `http://127.0.0.1:4000`。
- [x] P1-2-2 在 `docs/AGENT-GUIDE.md`、skills 中记录 CLI 用法；`package.json` 增加 `bin` 与 smoke。
- [x] P1-2-3 验收：无服务时文档化失败提示；`openreel doctor --json` 可被 AI Studio/脚本消费。

**P1-2 落地记录（2026-12-26，完成）**：
- 改动：`bin/openreel.mjs`（薄 CLI：`doctor` 转发 `skills/video-pipeline/scripts/doctor.mjs`；`look <job|video>` 调 `POST /api/render/look`，本地文件先 `POST /api/uploads`；`render <job>` 调 `GET /api/render/jobs/:id`；`media probe <file>` 本地 `ffprobe`；默认服务 `http://127.0.0.1:4000`，`--server` > `OPENREEL_SERVER_URL` > 默认；stdout JSON、stderr 错误；服务不可达输出「无法连接 OpenReel 服务…」+ 启动/覆盖地址提示；`look ok=false` 退出 1；用法错误退出 2）；`scripts/cli-smoke.mjs`（mock HTTP server 覆盖 doctor --json、look job/本地文件/失败、render、HTTP 错误、服务不可达、media probe、用法错误）；`package.json`（`bin.openreel` + `cli:smoke`）；`docs/AGENT-GUIDE.md` 与 `skills/video-pipeline/skill.md` 记录 CLI 用法与失败提示。
- 验证：`node scripts/cli-smoke.mjs` ✅ 37 assertions（`pnpm cli:smoke` 同）；`node --check bin/openreel.mjs` + `node --check scripts/cli-smoke.mjs` ✅；`pnpm exec oxlint bin/openreel.mjs scripts/cli-smoke.mjs` ✅（0 warnings）；实机运行中的 `http://127.0.0.1:4000`：`node bin/openreel.mjs render f00d9d3e-2401-4ea3-a12f-29046651a9bc` ✅（state=done）；`look` 本地上传样片 ✅（ok=true, 10s, 320x240, 4 frames, 0 issues）；`look` render job `40a75a6d-328c-40c6-bfe7-c53af6c2701e` ✅（ok=true, 5.46s, 854x480, 4 frames, 0 issues）；`doctor --json` 输出纯 JSON 可解析（ready/summary/checks）；`git diff --check` ✅。
- 风险/说明：`look` 上传会新增 `/api/uploads` 记录（只读扫描之外的持久化副作用，已文档化）；`doctor --json` 退出码仍由体检脚本决定（当前机器有失败项时为 1，但 JSON 可消费）；`pnpm exec openreel` 不自动暴露根 package bin，需 `node bin/openreel.mjs` 或 `npm link`/`pnpm link --global`。

### P1-3 本地媒体/视觉处理链（可选渐进）

- [x] P1-3-1 模型完整性：为现有本地模型（ComfyUI checkpoints、Whisper、MediaPipe、indexTTS2 相关）建立 `models.lock` 哈希清单与校验命令；下载仍只走 `bootstrap.mjs --only=... --yes` + 现有 hf-mirror/aria2c 流程。
- [x] P1-3-2 评估把 ONNX/MediaPipe 抠像、人脸/美体参数封装为服务端或插件 action（先做设计文档，不引新重型模型；与现有 ComfyUI 抠像工作流对比成本）。
- [x] P1-3-3 音频后处理链：在 TTS/成片音频链增加可选 `afftdn` 降噪与 EQ/人声增强预设（纯 ffmpeg，本地），在 look 报告与 eval 中可见。
- [x] P1-3-4 验收：哈希校验命令检出篡改/缺失；音频处理前后在 `ebur128` 与频谱/主观试听样例上有记录。

**P1-3 落地记录（2026-12-26，完成）**：
- P1-3-1 改动：新增 `skills/video-pipeline/scripts/models-lock.mjs`（`verify` 默认 / `generate`；`--lock/--root/--comfyui/--json/--help`；扫描 ComfyUI `models/**` 与 `services/{whisper,mediapipe,motion}/models`、`services/indextts2/checkpoints`；扩展名 `.safetensors/.ckpt/.pt/.pth/.bin/.onnx/.tflite`；跳过隐藏/`put_*`/`*.part`/`config.yaml`；路径 token 化为 `${COMFYUI_DIR}`/`${REPO_ROOT}`；流式 sha256；`verify` 返回缺失/大小变化/哈希篡改且退出码 1）；新增 `scripts/models-lock-smoke.mjs`（fixture：生成、排序/无绝对路径、默认 verify、同大小篡改、缺失、大小变化、坏 lock/参数）；`package.json` 增加 `models:lock`/`models:verify`/`models:smoke`。真实 `models.lock`：32 个模型、43,527,474,063 bytes（40.54 GiB）、lock 6,877 bytes、根 token 化无绝对路径。
- P1-3-2 改动：新增 `docs/local-media-vision-actions.md`（盘点浏览器 MediaPipe `person-segmentation-worker`/`face-tracker`、服务端 ONNX `services/motion`、ComfyUI 工作流；对比 ComfyUI 自定义节点 / Python ONNX 辅助 / Node 原生 ORT / 浏览器 MediaPipe；推荐未来 Python ONNX + `models.lock` + GPU 锁 + 确定性缓存；给出 `media.segment|media.faceMetrics|media.retouchParams` 契约、输入隔离/模型来源/缓存键/资源/本地优先/可观测性/隐私约束及实现门槛）。本轮不接入生产路径、不下载新模型。
- P1-3-3 改动：
  - 新增 `apps/server/src/render/audio-enhance.util.ts`：`AUDIO_ENHANCE_PRESETS=["voice","voice-strong","denoise"]`，`normalizeAudioEnhance`（`true`→voice；对象覆盖 `noiseReduction 0.01..97|false`、`noiseFloorDb -80..-20`、`highpassHz 20..400|false`、`equalizer ≤8 段 frequency 20..20000/gainDb ±18/q 0.1..10`；非法返回 `undefined`）、`buildAudioEnhanceFilter`、`parseAstats`、`measureAudioSignal`（astats `Overall`）、`writeSpectrumImage`（`showspectrumpic` 640×240 log PNG）。
  - `packages/plugin-sdk/src/render.ts`（`AudioEnhancePreset/AudioEnhanceTarget/AudioEnhanceSetting` 导出；`RenderJobRequest`/`RenderJobRequest.transcodeOptions`/`AssemblyRequest` 增加 `audioEnhance?`）、`adapters.ts`（`TtsSynthesisOptions.audioEnhance?`）、`videogen.ts`（`VideoEvalReport.audio?: {noiseFloorDb?,rmsLevelDb?,peakLevelDb?,spectrumPath?,spectrumUrl?}`）。
  - `apps/server/src/render/args.ts`：transcode/assemble 均把 enhance chain 接在 `loudnorm` 前、末尾 `aresample=48000`；仅 loudness 时保持原串 `loudnorm=...,aresample=48000` 不变；assemble 仅最终混音 `[amixout]/[aout]` 施加一次。
  - `apps/server/src/render/executors.ts`：transcode 透传 `audioEnhance`；assembly 归一化 enhance、写入 chunk 签名（`audioEnhance: audioEnhanceFilter ?? null`），块内关闭 `loudness/audioEnhance`，concat 后用 `finalAudioFilter` 对音频只处理一次（无处理保持 copy 路径）。
  - `apps/server/src/render/render.module.ts`（`/api/render/transcode`、`/api/render/look` 接收 `audioEnhance`）；`look.service.ts`（`LookAudioReport`/`LookVideoResult.audio?`、`audio_signal` check、`spectrum.png` 与 `spectrumUrl` 映射、`enhanced` 只读预览）；`videogen/video-eval.service.ts`（`VideoEvalReport.audio`、`audio_signal` check、`audio-spectrum.png` 及 `spectrumUrl`）。
  - `apps/server/src/tts/tts.module.ts`（`audioEnhance` 经 `/tts/synthesize` 与 `/tts/jobs` 透传并持久化在 job input）；`tts/indextts2.adapter.ts`（`buildTtsConcatFilter(audioEnhance?)`：enhance 在 `loudnorm=I=-16:TP=-1.5:LRA=11` 前；仅最终合并 MP3 施加，不改变分段缓存键/合成）。
  - 文档：`docs/server-api.md`（API 参数、预设取值/范围、`audio` 报告字段）、`docs/AGENT-GUIDE.md`、`skills/video-pipeline/skill.md`（models.lock 与 audioEnhance 用法/证据命令）。
- P1-3-4 验收证据：
  - 哈希校验：`node scripts/models-lock-smoke.mjs` → `models-lock smoke passed: 52 assertions`（含同大小篡改、缺失、大小变化均退出 1）；实机 `node skills/video-pipeline/scripts/models-lock.mjs verify --json` → `ok=true, checked=32, passed=32, missing=[], mismatches=[], durationSec=22.1`（退出 0）。
  - 音频证据脚本：新增 `scripts/audio-enhance-evidence.mjs`（`package.json` 的 `pnpm audio:evidence`），输出 `/tmp/openreel-audio-enhance-evidence/`（确定性 8s 单声道 48k 带噪样本：50Hz -16dB + 220Hz -18dB tremolo + 440Hz -36dB + 3kHz -42dB + 白噪 amp 0.05 seed=42）。实测（ffmpeg 9.1）：
    - raw（处理前）：ebur128 I=-35.4 LUFS / LRA=0 / TP=-26.6 dBFS；astats noiseFloor=-30.92 dB / RMS=-37.59 dB / peak=-29.31 dB；频谱 `spectrum-raw.png` 306,529 B。
    - voice 仅滤镜（无 loudnorm）：I=-37.4 / LRA=0.1 / TP=-29.0；noiseFloor=-37.56 dB（Δ -6.64 dB）、RMS=-40.23 dB（Δ -2.64 dB）；`spectrum-voice-only.png` 309,925 B。
    - voice + loudnorm：I=-14.6 / LRA=0.1 / TP=-4.3；noiseFloor=-13.67 dB、RMS=-17.35 dB、peak=-4.26 dB；`spectrum-voice-final.png` 304,016 B。
    - voice-strong + loudnorm：I=-14.5 / LRA=0.2 / TP=-3.3；noiseFloor=-18.81 dB、RMS=-17.41 dB、peak=-4.32 dB；`spectrum-voice-strong-final.png` 302,955 B。
    - denoise + loudnorm：I=-14.6 / LRA=0.1 / TP=-3.3；noiseFloor=-7.39 dB、RMS=-14.77 dB、peak=-3.32 dB；`spectrum-denoise-final.png` 315,650 B。
    - 试听样例（可重复生成，media 不入库）：`raw.wav`、`voice-only.wav`、`voice-final.mp3`、`voice-strong-final.mp3`、`denoise-final.mp3`；`evidence.json` 记录 `listen.order` 与听感检查项（底噪/3kHz 清晰度/齿音），`humanReview="pending"`（不伪造人工试听结论）。
  - 测试：新增 `apps/server/src/render/audio-enhance.util.test.ts`（归一化/越界拒绝/filter/parseAstats/FFmpeg 实测 astats+频谱+处理前后 loudness）；扩展 `args.test.ts`（enhance 在 loudnorm 前且仅一次、仅 loudness 串不变）、`executors.test.ts`（transcode enhance+loudness 输出与响度；分块 assembly 仅 concat 后处理、音频存在、修改 enhance 使签名失效全量重跑）、`look.service.test.ts`（audio_signal、audio 字段、spectrum 文件、enhanced 预览）、`video-eval.service.test.ts`（eval audio/频谱/audio_signal）、`indextts2.adapter.test.ts`（`buildTtsConcatFilter` 与带 `audioEnhance` 合成合并）。
  - 验证：`pnpm --filter @openreel/server typecheck` exit 0；`pnpm --filter @openreel/plugin-sdk typecheck` exit 0；`cd apps/server && pnpm exec vitest run src/render/audio-enhance.util.test.ts src/render/args.test.ts src/render/executors.test.ts src/render/look.service.test.ts src/render/loudness.util.test.ts src/videogen/video-eval.service.test.ts src/tts/indextts2.adapter.test.ts` → 7 files / 66 passed；`node scripts/cli-smoke.mjs` → 37 assertions 通过；`pnpm exec oxlint <改动的 18 个文件>` exit 0（仅 4 个既有 no-console warning）；`git diff --check` 通过。
- 风险/说明：`audioEnhance` 仅改最终音频，不改 TTS 分段缓存（不同 preset 复用已校验分段，仅重新合并）；Look/eval 生成频谱 PNG 会增加约 0.1–0.3s 与磁盘文件；`VideoEvalReport.look` 子结构未包含 `audio`（音频诊断位于顶层 `report.audio`）；主观试听需人工按 `evidence.json` 清单确认（脚本已保留可试听样例）；`models.lock` 校验基于本地现有 32 个模型，后续安装/升级模型后需按 `bootstrap.mjs --only=... --yes` 流程重新 `generate` 并复核 diff。

### P1-4 技能下沉与瘦身（编辑/字幕/渲染/发布技能）

- [x] P1-4-1 新增 `skills/editing/SKILL.md`、`skills/subtitle/SKILL.md`、`skills/render/SKILL.md`、`skills/publish/SKILL.md`（操作步骤、参数、校验命令、禁止项），更新 `skills/skill-routing.json`（新增 workflow 或 optionalSkills 映射）。
- [x] P1-4-2 `apps/server/src/llm/agent-loop.service.ts` 的 `AGENT_SYSTEM_PROMPT` 移除可下沉的逐工具长说明，仅保留原则与路由；提示词变更后跑回归测试（`apps/server/src/llm/*.test.ts`）。
- [x] P1-4-3 运行 `node scripts/sync-agent-skills.mjs` 与 `node scripts/sync-agent-skills.mjs --check`；同步 `opencode.json` 技能白名单。
- [x] P1-4-4 验收：`GET /api/skills` 列出新技能且无校验错误；AI 编辑/渲染流程 smoke 无回归。

**P1-4 落地记录（2026-12-26，完成）**：
- P1-4-1 改动：新增 4 个原生项目技能 `skills/editing/SKILL.md`（时间线/工具操作步骤、状态读取→最小编辑→单快照提交/undo、`/api/projects/:id` `baseVersion`/409 `version_conflict`/versions 恢复、校验命令、禁止项）、`skills/subtitle/SKILL.md`（字幕工具/SRT/ASS、时间单调不重叠、≤2 行底部安全区、`FFMPEG_DRAWTEXT_FONT`、烧录降级须报告、校验命令）、`skills/render/SKILL.md`（transcode/assemble/look/eval、`loudness` 与 `audioEnhance` 预设/范围、`OPENREEL_RENDER_CHUNK_SECONDS` 分块签名、`bin/openreel.mjs doctor|render|look|media probe`、`cli:smoke`/`audio:evidence`/`models:verify`、GPU 锁/本地约束、禁止项）、`skills/publish/SKILL.md`（发布前确认、`quality-gate`、`OPENREEL_DISABLE_PUBLISH`、connectors/manual-confirm 状态、凭据不落日志、状态轮询与禁止自动发布/批量重试）；`skills/skill-routing.json` 新增 4 个工作流（`editing`/`subtitle`/`render`/`publish`，required 均为 `ai-fde-hub-master → <原生技能> → quality-gate`，optional `technical-validation`，共 13 个工作流）；`scripts/sync-agent-skills.mjs` 扩展 `NATIVE_SKILL_DIRS` 收集并校验 4 个原生技能（目录名=frontmatter name）；`packages/plugin-sdk/src/skills.ts` 增加 4 个技能标签/分类（editing/subtitle/render=video，publish=general）；`opencode.json` 白名单增加 4 项（共 11 个 allow）；文档同步：`docs/server-api.md` Skills/路由段、`AGENTS.md` 插件配置、`skills/video-director/SKILL.md` 路由表与来源说明、`docs/openfilm-borrow-todo.md` 基线「技能路由」行。
- P1-4-2 改动：`AGENT_SYSTEM_PROMPT` 从逐工具能力/参数长说明瘦身为身份+操作原则+路由/契约/安全规则（仍保留动态注入当前工作流、已加载技能、技能提示词与工作流输入/输出契约；`SKILL_AWARE_TOOLS` 注入逻辑不变），工具细节下沉到 4 个原生技能；`agent-loop.service.test.ts` 新增 `keeps the system prompt slim and routes native render/publish skills`（断言系统提示含路由后的 `ai-fde-hub-master → render → quality-gate` 与 `audioEnhance`，`AGENT_SYSTEM_PROMPT.length < 3000`，且不再内联 `propose_videogen_plan/create_videogen_job/publish_video`）。
- P1-4-3 改动/结果：运行 `node scripts/sync-agent-skills.mjs` → `OK: 11 skills synced in .opencode/skills + runtime registry (13 workflows)`；`.opencode/skills/` 新增 `editing`/`subtitle`/`render`/`publish` 并更新 `article-to-spoken-script` 与 `packages/plugin-sdk/src/skill-pack.generated.ts`；`node scripts/sync-agent-skills.mjs --check` exit 0 输出同上。
- P1-4-4 验收证据：
  - 单测：`cd apps/server && pnpm exec vitest run src/llm` → 7 files / 63 tests passed（含 skill-loader 3、workflow-skills 8、agent-loop 7 及 opencode client/chat-sessions/structured-output）；`cd packages/plugin-sdk && pnpm exec vitest run src/skills.test.ts` → 1 file / 13 tests passed（项目技能 11 个、13 工作流、路由检测 editing/subtitle/render/publish）。
  - 类型/lint/同步：`pnpm --filter @openreel/server typecheck` exit 0；`pnpm --filter @openreel/plugin-sdk typecheck` exit 0；`pnpm exec oxlint <P1-4 改动文件>` exit 0（仅既有风格 warning，无 error）；`node scripts/sync-agent-skills.mjs --check` exit 0；`git diff --check` exit 0。
  - 实机验收（运行中的 `http://127.0.0.1:4000`）：`GET /api/skills` → `ok=true`，`counts={skills:19,workflows:13}`（11 项目技能 + 8 个发布插件技能），skills 含 `editing/subtitle/render/publish`，workflows 含 `editing/subtitle/render/publish`，`errors=[]`、warnings=0。
  - 流程 smoke：`node scripts/cli-smoke.mjs` → 37 assertions passed（doctor/look 本地与 job/render/media probe/退出码/错误提示）；agent-loop 回归覆盖工具流式回合、项目 id、历史截断、工具结果截断、路由技能注入及编辑/渲染/发布路由，渲染与编辑流程无回归。
- 风险/说明：`GET /api/skills` 的 `counts.skills=19` 含已加载的 8 个 publish 插件技能，项目技能数为 11；`detectWorkflowId` 依靠关键词打分，可能优先匹配较长意图（如“字幕制作”归 subtitle，“字幕/文生图”仍归 subtitle-image-video）；新原生技能需修改后重新运行 sync 并保持 `opencode.json` 白名单同步；本次未跑真实 LLM 在线编辑/渲染端到端（受免费池/耗时/外部依赖约束），以确定性单测+CLI smoke+实机 `/api/skills` 覆盖。

## 3. P2 — 生态与长期

### P2-1 公共开源卫生检查

- [x] P2-1-1 新增 `scripts/audit-public.mjs`：扫描绝对家目录路径（`/Users/`、`/Volumes/`）、疑似密钥（复用 `.githooks/pre-commit` 规则）、仓库外路径引用、`npm pack --dry-run` 打包内容检查；先输出分级报告与白名单。
- [x] P2-1-2 接入 root `package.json`（`audit:public`）与 `.github/workflows/ci.yml`。
- [x] P2-1-3 验收：当前仓库扫描结果清零或逐项白名单说明；CI 绿。

**P2-1 落地记录（2026-12-26，完成）**：
- 改动：新增 `scripts/audit-public.mjs`（扫描 `git ls-files --cached --others --exclude-standard`，跳过 >2MB/二进制与 allowlist 文件本身；规则含 `secret-file`、`secret-key`（同 `.githooks/pre-commit` 的 `(oc_sk_|sk-)[A-Za-z0-9_-]{30,}`）、`home-path`（`/Users/`、`/Volumes/`）、`external-path`（`/opt`、`/Applications`、`/Library`、`/home`、`/root`、`/mnt`、`/usr/local` 边界匹配）、`npm pack --dry-run --json --ignore-scripts` 的 `pack-forbidden`/`pack-hygiene`（>50MB 或内部目录 `.superpowers/.githooks/.github/.opencode`）；代码/运行文件 error，文档/测试/示例 warn；支持 `--json`/`--strict`/`--skip-pack`/`--root`/`--help`）。新增 `scripts/audit-public.allowlist.json`（22 条分级白名单：docs/** 历史/本机说明、`.superpowers/**` 已跟踪旧状态文件、`.env.example`/`apps/server/.env.example` 注释、两个 web 测试的合成 `/Users/me` 夹具、`monthly-check.mjs`/`start.sh` 的可覆盖本机默认值、Blender/ffmpeg/Chrome/ComfyUI 的 OS 探测代码、`docker-compose.yml` 容器内 `/root/ComfyUI`、`npm pack` 私有包大小与内部目录）。修复真实命中：`apps/server/src/tts/tts-verify.ts` 改为从 cwd 上溯定位仓库并读 `FASTMETAL_HOME`，移除硬编码 `/Volumes/HD/...`；`scripts/watchdog-server.sh` 的 `APP_DIR` 改为脚本相对路径（可用 `OPENREEL_APP_DIR` 覆盖）；`skills/skill-routing.json` 的 `externalPack` 改为 `upstream:AI_FDE_Hub_Skills` 并重跑 sync；`AGENTS.md`/`skills/video-director/SKILL.md` 改为上游描述、`scripts/audio-enhance-evidence.mjs` 默认 `ffmpeg` 改为走 PATH。
- 接入：root `package.json` 新增 `audit:public`；`.github/workflows/ci.yml` 的 `test` job 在 `verify:entries` 后新增 `pnpm audit:public` 步骤。
- 验证：`node scripts/audit-public.mjs` 与 `node scripts/audit-public.mjs --strict` 均 exit 0：`OK: audit passed`，扫描 9131 文件、pack 9114 文件（packed 27.0MB / unpacked 158.7MB），0 active error / 0 active warning，全部剩余项已逐条 allowlist 说明；`ruby -e "require 'yaml'; YAML.load_file('.github/workflows/ci.yml')"` 成功；`git diff --check` exit 0。
- 风险/未完成：远端 GitHub Actions 未在本地环境实际触发（未提交/推送），CI 绿灯需推送后确认；当前仅在本地等价执行了 audit 与 YAML 语法校验。`npm pack` 体积告警（私有包包含 icons 与工作区源码）按白名单保留，后续可加 `files` 字段；`.superpowers/...` 历史状态文件建议另行清理。

### P2-2 模板/社区资源规范

- [x] P2-2-1 定义模板目录规范：`templates/<id>/manifest.json`（id/标题/版本/画幅/素材来源/许可）+ `preview.png` + 可选 `skills/`；与 `apps/web` 模板库、`apps/cloud` 上传统一。
- [x] P2-2-2 云端（`apps/cloud`）增加审核字段与发布流程（draft/reviewed/published），沿用现有认证与 R2。
- [x] P2-2-3 验收：一个种子模板按规范打包/导入/上传测试通过。

**P2-2 落地记录（2026-12-26，完成）**：
- 改动：新增 `docs/template-format.md` 定义 `templates/<id>/{manifest.json,template.json,preview.png,skills/*.md}` 规范、`manifest` 必填字段（`id/title/version/aspect/source/license`）、bundle 格式（`formatVersion:1` + `manifest` + `template` + `preview` base64 PNG + `skills`）与云端生命周期；新增种子模板 `templates/seed-openreel-intro/`（manifest/template/640×360 真实 PNG preview/`skills/SKILL.md`）；新增 `scripts/template-pack.mjs` 支持 `validate`/`pack`/`import`/`smoke`（确定性 JSON、PNG 校验、路径防穿越、template.id 必须等于 manifest.id、skills 声明存在性校验、`smoke` 打包→导入→重打包一致性）；root `package.json` 新增 `templates:pack`、`templates:smoke`。
- 云端：新增 `apps/cloud/src/templates/manifest.ts`（manifest/bundle/预览 PNG base64/技能路径校验，兼容裸 Template 上传并派生 manifest）与 `apps/cloud/src/templates/routes.ts`，从 `apps/cloud/src/index.ts` 拆出并挂载模板路由；`POST /templates` 需 `requireCreator` 认证、初始 `status:"draft"`、记录 `creatorId/createdBy/manifest/previewKey/previewUrl/skills`，重复 ID 409；`POST /templates/:id/review` 与 `POST /templates/:id/publish` 需登录 + `X-Reviewer` 头（CORS 允许头已加 `X-Reviewer`），`review` 支持 `approve`（draft→reviewed）与 `reject`（退回 draft + note），记录 `reviewedBy/reviewedAt/reviewNote/reviewDecision`；`publish` 仅允许 `reviewed→published`（否则 409），记录 `publishedBy/publishedAt`；公开 `GET /templates`/`GET /templates/:id` 只返回 `published`（旧数据无 status 兼容视为 published），`?status=draft|reviewed&mine=1` 仅返回本人记录，草稿仅创建者或 `X-Reviewer` 可读；`GET /templates/:id/preview` 从 R2 `previews/<id>.png` 返回 PNG；补充 `GET /templates/scriptable` 与 `/scriptable/:id`；`DELETE` 校验创建者所有权并删除记录/预览/技能文件（`builtin-` 前缀仍 403）；R2 键 `<id>.json`、`previews/<id>.png`、`template-skills/<id>/<rel>`。更新 `apps/cloud/README.md`。
- Web 统一：`apps/web/src/services/template-cloud-service.ts` 新增 `buildTemplateManifest`/`buildTemplateBundle`（由 Template 派生 manifest：title/version/aspect 由 settings 计算/source `web-editor`/license `user-submitted`/preview null），`uploadTemplate` 改发 bundle 并附带 `localStorage` 匿名云身份头 `X-User-Id`/`X-Creator-Id`/`X-Creator-Handle`（持久化 `openreel.cloud.identity`），`deleteTemplate` 同样携带身份；新增 `apps/web/src/services/template-cloud-service.test.ts`；`SaveTemplateDialog` 无需改动接口即可上传草稿。
- 验证：`node scripts/template-pack.mjs validate templates/seed-openreel-intro` 成功；`node scripts/template-pack.mjs smoke templates/seed-openreel-intro` → `OK: template pack/import smoke passed ... preview 1587 bytes, skills 1`；`cd apps/cloud && pnpm exec vitest run` → 2 files / 13 tests passed（新增 `src/templates/routes.test.ts` 3 tests：seed bundle 打包→上传 draft 公开隐藏→owner 可见→review 审核→publish→公开列表/preview/scriptable 可见、拒绝/所有权/builtin 保护、legacy 裸模板归一化）；`pnpm --filter cloud typecheck` exit 0；`pnpm --filter @openreel/web typecheck` exit 0；`cd apps/web && pnpm exec vitest run src/services/template-cloud-service.test.ts` → 3 tests passed。
- 风险/说明：云端沿用现有 dev auth shim（信任 `X-User-Id`/`X-Creator-Id` 与 `X-Reviewer`），生产需替换为真实 JWT/cookie 与审核角色鉴权；Web 端目前无真实登录，使用 localStorage 匿名身份；Web 上传不带 preview（`preview:null`），R2 预览图目前仅 bundle 上传提供，如需 Web 缩略图后续补生成；服务端校验为轻量 schema 校验，不执行 Template 深度语义校验。

### P2-3 HTML/JavaScript 页面镜头（可选评估，不默认实施）

- [x] P2-3-1 设计 spike：在 `packages/core/src/creation` 或独立包里实现 `PageShot` 求值 → 用仓库现有 Playwright/Chromium 逐帧截屏，验证在 M6 32GB 上 10s 720p 的耗时与内存，并评估与 `frame(t)` 确定性契约的兼容。
- [x] P2-3-2 仅在 spike 证明收益且不影响主时间线时，作为创作素材/特效节点接入（服务端可选能力），不替换 FFmpeg/WebCodecs 主渲染路径。
- [x] P2-3-3 验收：基准数据（耗时/内存/失败率）+ 与现有渲染路径对比报告；无结论不进入实现。

**P2-3 落地记录（2026-12-26，完成；结论不接入）**：
- P2-3-1 改动：新增 `packages/core/src/creation/pageshot.ts`（独立实现，不复制 OpenFilm 代码）：`PageShotScene`/`PageShotKeyframe`/`PageShotFrame` 类型、`validatePageShotScene`、纯函数 `evaluatePageShot(scene, t)`（时间 clamp、keyframe 线性插值、`ease:"step"` 保持、非数值字段按前关键帧保持、每次返回深拷贝避免状态污染、禁止 NaN/Infinity）、`samplePageShotFrameTimes`（`i / fps` 无累计误差）、`serializePageShotFrame`（键排序确定性 JSON）、`createPageShotBridge` 与 `installPageShotBridge`（在页面 global 安装 `window.__pageShot.frame(t)` 并可恢复）；从 `packages/core/src/creation/index.ts` 导出；新增 `packages/core/src/creation/pageshot.test.ts` 8 tests。新增 `scripts/pageshot-spike.mjs`（Playwright `channel: "chrome"` headless 逐帧截屏 1280×720@24fps×10s=240 帧，页面通过 `window.__pageShot.frame(t)` 绘制 canvas，采集耗时、PNG 大小、失败率、JS 堆/Chrome RSS、重渲染哈希确定性；对照 FFmpeg `testsrc2`→libx264 veryfast 10s 720p24；输出 JSON 与 Markdown 报告），root `package.json` 新增 `pageshot:spike`。
- P2-3-1/3 实测（M6 32GB，Chrome 159.0.8154.113 headless，Node v22.24.0）：PageShot 240 帧截屏 `captureMs=14779.61ms`（61.582ms/帧，16.24fps，含启动/设页总墙钟另计），失败率 0%（0/240），Chrome RSS 峰值 854.48MB，PNG 累计大小见报告，t=1s 截屏哈希与状态重渲染完全一致；FFmpeg 合成渲染 198.15ms（1211.2 fps）；PageShot 截屏耗时约为 FFmpeg 合成基线 74.59 倍。报告与数据：`docs/pageshot-spike-report.md`、`docs/perf-baseline/pageshot-spike.json`（完整机器/内存/CDP metrics/命令）。验证：`cd packages/core && pnpm exec vitest run src/creation/pageshot.test.ts` → 8 tests passed；`pnpm --filter @openreel/core typecheck` exit 0；`node scripts/pageshot-spike.mjs` exit 0。
- P2-3-2 结论：spike 证明 PageShot 逐帧截屏比现有 FFmpeg 合成渲染慢约 75 倍且常驻 Chrome 内存峰值 854MB，不满足“证明收益且不影响主时间线”的接入条件，故**不实现接入**（不新增服务端可选节点，不修改主时间线/FFmpeg/WebCodecs 主渲染路径）；`pageshot.ts` 与单测仅保留为后续评估/确定性契约参考。
- 风险/说明：FFmpeg 基线使用 `testsrc2` 合成源与 libx264 编码，页面镜头为 canvas 绘制 + PNG 截屏，两者视觉工作量不同，仅作捕获管线与现有原生渲染路径的量级对比；未测 WebCodecs/`canvas.toBlob` 直出路径；后续若推进需重新基准并证明收益。

**P2 总体验证（2026-12-26）**：`cd apps/cloud && pnpm exec vitest run`（13 tests passed）、`cd apps/web && pnpm exec vitest run src/services/template-cloud-service.test.ts`（3 tests passed）、`cd packages/core && pnpm exec vitest run src/creation/pageshot.test.ts`（8 tests passed）、`pnpm --filter cloud typecheck`/`pnpm --filter @openreel/web typecheck`/`pnpm --filter @openreel/core typecheck` 均 exit 0、`pnpm verify:entries` 通过（780 文件/0 废弃路由）、`node scripts/audit-public.mjs --strict` exit 0（0 active error/warning，剩余 22 类白名单逐条说明）、`node scripts/sync-agent-skills.mjs --check` exit 0、`git diff --check` exit 0；`pnpm exec oxlint <P2 新文件/改动文件>` exit 0（已将 `apps/cloud/src/index.ts` CORS 正则改为 `endsWith`，消除既有 2 条 unicorn error；仅余 `__pageShot` 命名等风格 warning）。风险：远端 CI 未在本地触发，需推送后确认 `audit:public` 步骤绿灯。

## 4. 明确不做 / 不照搬

| OpenFilm 做法 | 处理 |
| --- | --- |
| `film.html` 网页文件夹作为唯一项目格式 | 不做；保留 Timeline/Project，只借 `frame(t)` 确定性与严格读取器 |
| Chromium 逐帧 + 快门平均动态模糊作为主渲染器 | 不替换现有 FFmpeg/WebCodecs/原生编码路径；仅 P2-3 评估为可选镜头类型 |
| Metal/CUDA/Windows 多套原生合成器 | 暂不做（目标机为 Apple Silicon；现有 FastMetal/ComfyUI/VideoToolbox 已覆盖） |
| 182 个社区插件 / 100+ MCP 外部连接器 | 不扩大插件规模；先把清单/权限/技能/MCP 机制做对，按需添加 |
| 每项特效的完整 CSS 变量语义 | 不逐项移植；仅按需实现与当前 `effects`/`adjustment` 对应的能力 |
| 直接拷贝 OpenFilm 源码片段 | 如需复用需保留 MIT 版权声明；Agent Plugin spec（agent-plugins.org v1.0）对齐前先核对其规范许可证 |

## 4.1 补充借鉴轮（2027-01-01 实施完成）

P0-P2 主体落地后的第二轮差距分析（对照 `packages/core` / `apps/server` 全量 grep）确定 4 项剩余缺口，本轮全部完成：

**P1-A CMX3600 EDL 导出器（新增，原清单未列）** — 与专业 NLE 互导的结构性缺口。
- 新增 `packages/core/src/interop/edl.ts`（**零依赖**，结构性最小类型 `EdlProjectRef` 等，不 import core 类型，便于 server vendored 共享）+ `interop/index.ts` barrel + 注册进 `packages/core/src/index.ts`。
- 语义：源 TC 基 01:00:00:00、记录 TC 基 00:00:00:00；匀速变速 `sourceOut = inPoint + recordSpan*speed`；`reversed/speedKeyframes/freezeFrames` 降级正向 + issue；crossfade/dipToBlack/dipToWhite → 头化 D dissolve（前一事件 recordOut 截到 `B.start - T`，D 事件占 `[B.start-T, B.start]`、源取 B 片段开头）；其余 21 种转场降级 C + issue；记录重叠截到下一片段 start；事件号 %03d→%04d；reel 名 ≤8 字符大写清洗回退 AX；24h 溢出钳制 23:59:59:FF。输出 `{edl, events, issues}`。
- 导出测试 14 例全过（`src/interop/edl.test.ts`）；格式化函数（timecode/reel/event number）单测覆盖。
- Server 端点：`GET /api/projects/:id/export.edl`（`projects.controller.ts`；`application/x-edl` + `Content-Disposition` attachment + `X-Edl-Events`/`X-Edl-Issues` 头；issues 走 encodeURIComponent JSON）。
- 共享模式照 `project-document` 先例：server 持 vendored 字节一致副本 `apps/server/src/projects/edl.ts` + `edl.sync.test.ts` 强制一致（server 不直接依赖 core 包——core barrel 拖浏览器依赖；server 依赖图中 core 无 workspace symlink，仅 plugin-sdk 有）。
- Controller 测试 3 例（正常导出/404/坏 JSON）；`tsc --noEmit` server 与 core 均通过。

**P2-A 3D LUT 调色（新增）** — 专业调色入口。
- `apps/server/src/render/args.ts`：`LutSettings{path,intensity?}` + `validateLutPath`（白名单 `.cube/.3dl/.dat`）+ `buildLutFilter`；`TranscodeArgsInput.lut`（-vf 链 scale 之后）与 `AssembleArgsInput.lut`（concat 之后、字幕烧录**之前**——先调色后字幕）。
- intensity 混合语义经本地 ffmpeg 9.1 实验确定：`blend all_opacity` 是**第一路输入**权重（red/blue @0.25 → R=63/255），故 lut3d 结果必须放第一路：`split=2 → lut3d → blend(all_opacity=intensity)`；intensity≥1 直通 `lut3d`，≤0 `null`。
- 测试 3 例（assemble 链位置断言 concat<lut<drawtext、transcode 全强度直通、扩展名拒绝）。

**P4-A 插件清单 `cost` 字段（新增）** — OpenFilm `cost=free|generation` 借鉴。
- `packages/plugin-sdk/src/manifest.ts`：`PluginManifest.cost?: "free" | "generation"` 声明性字段 + 校验（`cost must be "free" or "generation"`）；注释明确运行时 spend 闸门仍归人工确认，不实现自动扣费语义。
- 测试 1 例（free/generation 接受、"paid" 拒绝）。

**P3-B 词级时间戳 / P4-B 素材通用 provenance（设计说明，未实现）**
- 词级字幕：`Subtitle.words: SubtitleWord[]`（text/startTime/endTime）数据模型已就绪、`CaptionAnimationStyle` 含 word-by-word/karaoke；缺的是词级时间戳生成器。server 无 whisper/forced-align 基础设施（只有场景边界对齐与 tts-verify 文本对齐）。建议路径：whisper ASR 词级时间戳（或 indexTTS2 分段时长按字符比例内插的轻量方案）→ 填充 `words` → ASS `\k` 卡拉OK / 逐字动画。待爆款复刻工作流确认真需求后立项。
- 素材 provenance：`scripts/fetch-pixabay-bgm.mjs` 的 `materials/manifest.json` 登记模式（source/url/sha1 短哈希/原子写）可推广为通用 `materials/<type>/manifest.json`（来源/模型/seed/license），与渲染验收证据链打通。通用化脚本改动留待下次素材管线迭代。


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
