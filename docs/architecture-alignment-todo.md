# 架构对齐改造清单（基于 2026-12-12 仓库实测）

> 目标：以《OpenReel 系统架构与全栈全景》为基准，对照当前仓库（`/Users/lee/Documents/ai/Video-ai`）实际代码，
> 列出已具备能力与真实缺口，并按优先级逐项改造。每项完成后补充验证命令与结果。
>
> 状态标记：`[x]` 已具备并核实 / `[ ]` 待改造 / `[~]` 部分具备

## 0. 现状核对（已完成）

| 架构描述 | 现状 | 证据 |
| --- | --- | --- |
| 多端前端（Web/Desktop/Studio/Image/Cloud Worker） | [x] | `apps/web`、`apps/desktop`、`apps/studio`、`apps/image`、`apps/cloud` |
| 共享核心引擎 `@openreel/core` | [x] | `packages/core`（MediaBunny、FFmpeg WASM、Mediapipe、ONNX、AssemblyScript WASM） |
| C++20 创作内核 | [x]（Phase 4 已删除旧包，桌面保留 `apps/desktop/resources/aurora` 预编译产物） | 原 `packages/creation-core` 已于 2026-12-25 按 D-4 B 删除；Aurora 预览改用 `packages/core/src/creation` CPU 光线追踪 |
| NestJS 11 + `node:sqlite` 本地优先服务端 | [x] | `apps/server/src`，`database/database.module.ts` |
| LLM 路由网关（免费池/冷却回退） | [x] | `apps/server/src/llm/opencode-free-models.ts`、`opencode.client.ts` |
| 长文 TTS 任务账本与断点续跑 | [x] | `tts-chunking.ts`、`tts-segment-ledger.ts`、`tts-jobs-recovery.test.ts`、`tts-chunk-cache.ts` |
| ComfyUI/视频生成流水线与 FFmpeg 渲染队列 | [x] | `apps/server/src/videogen/**`、`render/**`（SSE 进度、COEP/CORP 静态服务） |
| AES-256-GCM 加密发布插件系统 | [x] | `apps/server/src/publish/**`、`plugins/**` |
| 本地媒体执行层（ComfyUI :8188 / IndexTTS2 :8787 / motion / FFmpeg） | [x] | `services/indextts2`、`services/motion`、`services/whisper`、`services/mediapipe`、`docker-compose*.yml`（`services/chattts` 已删除） |
| 核心功能一：MD → 剧本 → 分镜 → 成片 | [x] | `apps/server/src/videogen/**`（plan/script/key-images/keyframe-animation/compose） |
| 核心功能二：超长文章 → 口播稿 → 分片语音 | [x] | `apps/server/src/tts/**`（oralize、spoken-text、chunking、ledger、cache、quality） |
| 核心功能三：口播视频 | [x]（轻量口播可用；重型口型驱动按“未配置”显式禁用） | `videogen/live.service.ts` + `apps/web/src/services/avatar-presenter/**`；`lipsync.json` 仍是占位模板，后端 409 拒绝派发、前端标注“口型驱动未配置” |
| 自治基础设施：Agent 自主探查/补装 ComfyUI 插件 | [x] | 见 P1-C C1–C5：`GET /api/videogen/comfyui/environment`、install plan/受控执行/白名单/回滚/单测均已落地 |
| 非核心一：爆款复刻拆解落库（分镜节奏/运镜 → SQLite 爆款复刻库） | [x] | 见 P0-A A1–A6：`reference_analyses` 表、`/api/reference/analyses`、爆款复刻面板与单测已完成 |
| 非核心二：爆款复刻（结构骨架 + 新主题 → 成片） | [x] | 见 P0-B B1–B4：`/api/reference/remix/plan`、`/api/reference/remix/jobs`、前端一键复刻与单测已完成 |

## 1. 缺口与改造任务

### P0-A 爆款复刻拆解落库：参考片分析 → 结构化入库 → 可检索爆款复刻库

- [x] A1. 新增 SQLite 表 `reference_analyses`（id、来源、标题、时长、结构 JSON、运镜 JSON、标签、创建时间）与检索索引。
- [x] A2. 新增 `apps/server/src/reference/` 模块：`analyze(input)` 用 ffprobe/场景切分提取节奏，再用 LLM 产出结构化「分镜节奏 + 卡片运镜手法」。
- [x] A3. 严格 Schema 校验（`reference.types.ts` 归一化 + 边界约束），不合法时自动降级确定性拆解。
- [x] A4. REST：`POST /api/reference/analyses`、`GET /api/reference/analyses?q=`、`GET /api/reference/analyses/:id`、`DELETE`。
- [x] A5. 前端入口：AI Studio「爆款复刻」面板（原「参考拆解」）（列表/搜索/详情/删除）。
- [x] A6. 单测：入库检索、LLM 输出归一化、非法输出降级。

### P0-B 爆款复刻：参考骨架 + 新主题 → 复用生产管线出片

- [x] B1. 新增 `POST /api/reference/remix/plan`：输入 referenceAnalysisId + 新主题，产出新 `VideogenPlan`（保持节奏骨架，替换台词/画面）。
- [x] B2. 新增 `POST /api/reference/remix/jobs`：直接创建 videogen 任务并返回 jobId。
- [x] B3. 前端：爆款复刻库详情内「一键复刻」（生成计划 + 直接出片）。
- [x] B4. 单测：骨架映射、主题替换、plan 归一化校验、无凭据确定性模板。

### P1-C Agent 自主装 ComfyUI 插件（带安全闭环）

- [x] C1. 环境探查：ComfyUI 服务版本、Python 版本、已装节点类、custom_nodes 目录、可写性、口型工作流就绪状态（`GET /api/videogen/comfyui/environment`）。
- [x] C2. 幂等安装计划：缺失节点 → 安装源（`comfyui-node-sources.json`）→ dry-run 输出（`POST /api/videogen/comfyui/install/plan`）。
- [x] C3. 受控执行：一次性确认令牌、日志落盘、安装后健康检查、失败自动回滚（只删除本次创建的目录）。
- [x] C4. 仅允许白名单来源（sources 文件为白名单，`COMFYUI_INSTALL_ALLOWLIST` 可进一步收窄），永不覆盖已有节点目录。
- [x] C5. 单测覆盖：探查、计划、令牌校验、幂等、失败清理（临时目录 + fake git）。

### P1-D 口播视频：接入口型驱动工作流

- [x] D1. 工作流模板入口：`COMFYUI_LIPSYNC_WORKFLOW` 或工作流目录 `lipsync.json`，token 为 `__IMAGE__` / `__AUDIO__`（含别名）。
- [x] D2. `ComfyUiService.generateLipSync`：上传人像 + 音频 → 运行工作流 → 转 MP4 → 把配音混回成片；`POST /api/videogen/lipsync` 暴露接口。
- [x] D3. 音画对齐：配音为长度基准（`-t audioDuration`），口播画面不足时定格补齐；现有成片自检已含时长偏差与静帧/黑帧检测。
- [x] D4. 口型驱动未安装时的显式禁用：`inspectLipSyncWorkflow()` 识别占位模板（`TODO_MuseTalk_Or_LipSync_Node`）与缺失节点，`GET /api/videogen/comfyui/environment` 返回 `lipSyncReady=false` + `lipSyncReason`；`POST /api/videogen/lipsync` 与兼容口播接口返回 409 拒绝派发占位工作流；前端 Live Studio 读取环境并显示“口型驱动（MuseTalk）：未配置”（`role=note aria-label="口型驱动未配置"`）。安装真实 MuseTalk 工作流并通过 `COMFYUI_LIPSYNC_WORKFLOW` 配置后自动激活（真实 30s 口型样片仍需安装模型后验收）。

### P1-E 长文 TTS 原子一致性加固

- [x] E1. 启动时对账：账本 `running` 但无缓存音频的分片 → 回退 `pending`；缓存音频存在但账本缺失/未完成 → 恢复为 `done`。
- [x] E2. 最终音频原子发布：合并/转码写 `.part` 临时文件，质检通过后 rename；分片按「文件 → 缓存 → 账本」顺序落盘。
- [x] E3. 崩溃注入测试：模拟中断后续跑不重复、不漏片（`tts-ledger-reconcile.test.ts`）。

### P1-F 字幕排版约束

- [x] F1. 统一字幕约束：下方居中、安全区、单行最大字数、语义断句（不截断）；服务端 ASS 渲染前自动拆分与换行，中文按字切分（core 同步修复）。
- [x] F2. 与画面主体/底部元素冲突检测：安全区溢出、超两行、与底部元素矩形重叠的启发式检测，接入成片质量自检。
- [x] F3. BGM ducking 与配音时长对齐的集成测试（`args.test.ts`：sidechaincompress 链 + `-t` 总时长）。

### P2-G LLM 结构化输出约束

- [x] G1. 所有 LLM JSON 出口统一 Schema 校验 + 修复重试 + 降级模板：新增共享 `llm/structured-output.ts`（`completeStructuredJson`），已接入视频计划、剧本分镜、提示词导演三个出口，非法输出带着错误回喂模型修复一次后再降级。
- [x] G2. 429/401/403 冷却回退的集成测试：429/403 已有覆盖，本轮补齐 401 账号冷却切换用例（`opencode.client.test.ts`）。

### P2-H 多端环境隔离复核

- [x] H1. COEP/CORP 响应头回归：web dev/preview 设置 COEP/COOP，desktop protocol 设置 COEP/COOP/CORP，server 静态媒体返回 `Cross-Origin-Resource-Policy: cross-origin`；新增 `files.controller.test.ts` 回归。
- [x] H2. Electron 原生 FFmpeg 侧载与 WASM 路径验收：Intel Mac 既有记录；2026-12-24 在 Apple M6（darwin/arm64）实机验收通过——`apps/desktop/resources/bin/darwin-arm64/ffmpeg` 为 Mach-O arm64（ffmpeg 7.1，含 libx264/h264_videotoolbox/libx265/hevc_videotoolbox），`pnpm -C apps/desktop test:run`（含 `test/ffmpeg-path.test.ts`、`test/encoder-probe.test.ts`、`test/export-integration.test.ts`、`test/media-integration.test.ts` 真二进制用例）30 文件/156 tests 全部通过；`apps/desktop/vitest.config.ts` 已纳入 `test/**/*.test.ts` 避免 test/ 套件被跳过。

## 2. 执行顺序

1. P0-A → P0-B（纯服务端代码，可单测，不依赖本机环境）
2. P1-E → P1-F（加固既有链路）
3. P1-C → P1-D（依赖本机 ComfyUI/Python 环境，需要用户确认后执行）
4. P2-G → P2-H（回归与验收）

## 3. 验证命令

```bash
pnpm --filter @openreel/server typecheck
pnpm --filter @openreel/server test:run
pnpm --filter @openreel/web typecheck
pnpm --filter @openreel/core test:run
```

## 3.1 执行记录

- 2026-12-12 P0-A/P0-B 完成：
  - 新增 `apps/server/src/reference/`（types/service/controller/module/test）与 `reference_analyses` 表。
  - 新增前端 `ReferenceLibraryPanel` 与「爆款复刻」页签（原「参考拆解」）、`services/server-ai/reference.ts`。
  - 验证：`pnpm --filter @openreel/server typecheck` 通过；`pnpm --filter @openreel/server test:run` 40 files / 219 passed（1 skipped）；`pnpm --filter @openreel/web typecheck` 通过。
  - 说明：视频路径分析依赖本机 ffmpeg/ffprobe；LLM 输出非法时自动降级为确定性拆解/模板。
- 2026-12-12 P1-C/P1-D/P1-E/P1-F 完成：
  - TTS：`reconcileTtsLedger` 在启动恢复时对账账本与分片缓存；最终音频改为 `.part` 临时文件质检后原子 rename。
  - 字幕：服务端 `subtitle-layout.ts` 统一安全区/两行/字数策略并在 ASS 渲染前拆分；成片自检新增字幕排版冲突检查；core 的中文按字语义切分修复。
  - ComfyUI：新增环境探查、白名单 dry-run 安装计划、一次性令牌执行、健康检查与回滚；环境探查已对真实本地 ComfyUI（284 节点 / Python 3.11.17）验证。
  - 口播：新增 `generateLipSync`（人像 + 音频 → 工作流 → 配音混回）与 `POST /api/videogen/lipsync`；口型模型需本地安装后激活。
  - 验证：`pnpm --filter @openreel/server test:run` 44 files / 248 passed（1 skipped）；server/core typecheck 通过。
- 2026-12-12 P2-G/P2-H 完成：
  - LLM 结构化输出：新增 `completeStructuredJson`（校验 → 带错误修复重试 → 可选降级），接入视频计划、剧本分镜、提示词导演；补 401 冷却切换测试。
  - 多端隔离：复核并回归 COEP/COOP/CORP 链路（web dev、desktop protocol、server 媒体响应）。
  - 验证：server typecheck 通过；新增 `structured-output.test.ts`、`files.controller.test.ts` 全部通过。
  - 未完成：H2 需要 Intel Mac 真机验收（Electron 原生 FFmpeg 侧载/WASM）。
- 2026-12-12 Agent 工具补齐：
  - 爆款复刻库注册 `search_reference_library` / `analyze_reference` / `remix_reference_plan`（只读与计划类，创建任务仍需用户显式操作）。
  - ComfyUI 注册 `probe_comfyui_environment` / `plan_comfyui_node_install`（安装执行必须用户确认）。
  - 验证：server typecheck 通过；`reference.module.test.ts` 通过。

## 4. 风险与约束

- 工作区存在未提交改动（llm/tts/videogen/web 等），改造不得覆盖既有脏改动。
- ComfyUI 插件安装会改动本机 Python 环境，必须白名单 + 确认 + 回滚。
- LLM 免费池不稳定，所有结构化输出必须有 Schema 校验与降级。
- 口播视频依赖本地模型与显存，验收需人工真机确认。
