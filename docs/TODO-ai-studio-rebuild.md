# AI Studio 三入口改造 TODO

依据：`docs/ai-studio-rebuild-plan.md`  
状态：分阶段实施；复选框只在代码/测试或运行证据实际通过后勾选。  
边界：保留既有 API；现有工作树修改属于既有改动，实施时不得丢弃或覆盖。安装/下载、破坏性数据迁移、生成媒体及第三方发布均需另行授权。

## 当前迭代：导航与默认参数

- [x] 建立本 TODO 并与方案文档关联。
- [x] 将 AI Studio 顶层主导航收敛为「视频生成 / 音频生成 / 爆款视频复刻」。
- [x] 将真实视频与数字人/PPT 放入视频生成内部模式选择，保留数字人现有子流程。
- [x] 口播稿默认目标从 5000 字调整为约 4000 字；同步测试与可见文案。
- [x] 跑 AI Studio 与 TTS 面板定向测试、Web typecheck；结果记录在交付说明。
- [x] 为 HTML slide renderer 标明未实现，不把现有 Markdown deck/PPT panel 描述成 HTML 视频导出。

首阶段基线验证：在 `apps/web` 执行 `pnpm exec vitest run src/components/editor/ai-studio/AIStudioPanel.test.tsx src/components/editor/inspector/TextToSpeechPanel.test.tsx src/components/editor/AIGenTab.test.tsx`（3 个测试文件、26 项通过）；`pnpm typecheck` 通过；仓库根目录 `git diff --check` 通过。未运行全量测试或浏览器 E2E。
P0 增补：同一段二次生成的定向断言确认请求携带 `forceRegenerate: true`，且播放器 URL 从旧 job 切换到新 job；服务端引擎输出、真实用户旧音频复现及 timeline/asset hash 仍未验证。
P0 增补：Web 定向测试覆盖 fresh take 身份、legacy localStorage session 补齐 segment identity、重挂载恢复、timeline clip metadata 与 active project ID 路由；server job JSON 保存身份字段。新增 per-take `pending/accepted/rejected` 审核 API 后，`apps/server/src/tts/tts-jobs-recovery.test.ts` 9 项、`apps/web/src/components/editor/inspector/TextToSpeechPanel.test.tsx` 22 项通过；两端 typecheck 与 `git diff --check` 通过。覆盖 project owner 校验、完成态校验、take 隔离、服务端恢复、Web 拒绝/接受及请求失败不改本地状态。未运行全量测试、浏览器 E2E；真实旧音频播放复现和 asset/hash/timeline 检查仍未做。
P0 增补：配音线 placement 以项目 timeline clip metadata 为来源；legacy localStorage 映射只在 clip/media 身份可唯一核对时增补 metadata，不删除旧值。Web 定向测试 `src/services/tts-project-placements.test.ts` 与 `src/components/editor/inspector/TextToSpeechPanel.test.tsx` 共 27 项通过，覆盖当前/旧 take、歧义旧映射、插入/替换和新 take 审核不重标旧 clip；Web typecheck 与 `git diff --check` 通过。未做真实项目关闭/重开与音频播放、asset/hash 验收。
P0 增补：项目 `aiStudio.tts` 保存当前/已接受 take 指针、历史 take/review 与 server/local asset manifest；只有活动项目 ID 匹配时写入。恢复时对本地 manifest 的 mediaId、Blob存在性、byteSize和可用SHA-256做只读核对；缺失/不符会保留原素材引用并提示从素材面板重新关联，无法计算SHA-256时单独提示试听核验。Web定向测试（TTS ledger、面板、project store、autosave）131通过/4跳过；Core project-document 9通过，Server mirror sync 1通过；Web/Server/Core typecheck、`git diff --check`通过，core/server project-document源码镜像一致。自动保存恢复路径有store集成测试，但未做真实浏览器/IndexedDB会话及用户项目重开、播放验收。
P0 增补：爆款复刻拆解与复刻任务开始按活动项目 `projectId` 归属；项目列表只显示本项目与兼容的旧全局分析，跨项目分析不可复刻/删除；新复刻成片 job 继承项目 ID。`reference.service/controller` 10项、AIStudioPanel 6项通过；Server/Web typecheck 与 `git diff --check` 通过。此为单工作流切片，不代表全流程 projectId 统一。
P2 增补：新增版本化 HTML slide spec 与无依赖纯 HTML 原型；Web 定向测试（spec 5项 + PPT panel 5项）通过，覆盖固定尺寸/安全区/font fallback ID、结构约束、转义、无脚本/外部资源及同输入字节稳定。Web typecheck通过。尚未接入实际预览/视频帧导出，未实测浏览器字体、像素级溢出/遮挡、M6本地HTML-to-frame或输出播放；故只标记spec子项。

## P0 — 保护现有改动与建立可恢复身份

- [ ] 审阅当前未提交修改，区分既有功能、未完成尝试和本轮新增；不重置/覆盖用户修改。
- [x] 增加 fresh-take UI 回归：对已完成段重生后，播放器以新 job 返回的 URL 为准；仍需真实复现用户报告的旧音频问题并记录 asset/hash/timeline 证据。
- [ ] 复现局部 TTS 重生后仍播放旧音频问题：记录新旧 job/take/asset ID、URL/hash、播放器 `currentSrc`、timeline clip 引用及重开项目结果。
- [ ] 用稳定 `projectId` 关联 video/audio/remix task、草稿、审核记录和 asset；迁移旧 TTS localStorage workspace 时保留旧数据。
- [x] 发布请求将活动 `projectId` 写入现有 audit、纳入幂等键，并由 Task Center 按项目过滤；Wizard 仅从实际打开的项目传入 ID，聊天工具沿用调用上下文。Server publish/task 13 项、Web wizard/store/records/card 19 项通过；Server/Web typecheck 与 `git diff --check` 通过。此为发布工作流切片，不代表全流程 projectId 统一。
- [x] 将爆款复刻分析与新复刻任务按活动项目 ID 归属；旧无项目分析保留为全局兼容记录。
- [ ] 为音频 segment 建立稳定 `segmentId`/source revision；新重生创建不可变 `takeId`/asset，替换必须由用户接受。
- [x] 增加审核 session 的 `segmentId`/`sourceRevision`、每次生成的 `takeId`，把身份随 TTS job 输入保存/查询，并写入新插入的 timeline clip metadata；旧 localStorage session 自动补齐身份。仍未提供完整历史 take UI、不可变资产版本或全工作流 projectId 统一。
- [x] 将每个已完成 TTS take 的 `pending/accepted/rejected`、审核时间与备注保存在现有 TTS job JSON；审核 API 校验所属 `projectId`，Web 仅在 API 成功后更新本地状态，刷新时从 job 恢复。无 schema migration。
- [x] 将配音线插入映射迁到项目 timeline clip metadata；旧 localStorage 只作可核对身份的兼容增补且不删除。定向测试覆盖当前 take 优先、旧 take 识别、陈旧/歧义映射拒绝和新 take 审核不篡改旧 clip。
- [x] 将当前/已接受 take 的项目级指针、历史 take/review 与 server/local asset manifest 写入项目 `aiStudio.tts` 并纳入 autosave 项目JSON；pending fresh take保留旧accepted pointer，只有审核accept才推进。Web ledger/store/TTS/autosave测试、Core validator测试与Server镜像同步测试通过。
- [x] 自动保存恢复只读校验本地 asset manifest 与媒体 Blob/byteSize/可用SHA-256；发现缺失/不符时保留素材引用并明确提示重新关联；SHA能力缺失单独提示，不伪称哈希已验。
- [ ] 验收：同文本 fresh take 输出新 asset；同索引/同长度文本不串段；刷新、重开项目和 timeline 播放均引用已接受的新 take。

## P1 — 逐镜视频审核与断点恢复

- [x] 为每个 scene/take 新增独立审核状态和审核事件；不得把现有 `locked` 当作用户批准。状态与最多 50 条事件保存在 `scene_status_json`，批准绑定当前 clip fingerprint。
- [x] 支持预览、批准、退回说明、单镜重生；单镜内容更新会先把job目录内旧take素材复制到场景take归档并保留历史预览链接，其他已批准镜头仍按fingerprint保留。
- [x] 所有当前 scene take 明确批准后才允许合成 480p 审片版；服务端 `execute` gate 与显式 compose API 都按当前 fingerprint 检查。
- [x] 720p upscale 服务再次要求 job `done`、480p review approved、整片 `eval.passed === true` 且输入计划为 480p；缺少任一条件时不调用 FFmpeg。`video-postprocess.service.test.ts` 5 项通过（FFmpeg/ffprobe 为 stub），仅为代码级 gate 证据。
- [ ] 480p 整片 review/eval 通过后才允许 upscale 到 720p；记录 ffprobe/eval 证据。
- [ ] 让任务在取消、服务重启、失败后从持久检查点恢复，不重复生成已通过镜头。
- [x] 实现 render worker 的跨进程 claim/lease：queued job 单一原子领取，running lease 过期可重领；心跳续租和状态更新均校验 owner，取消会清租约，优雅退出将任务放回队列，启动与定时扫描会恢复可领取任务。schema 只新增 `render_jobs.lease_owner/lease_expires_at` 与索引（通过现有幂等 `ADD COLUMN IF NOT EXISTS`）；`render.service.test.ts` 与 `queue.service.test.ts` 共 9 项通过，覆盖双worker只执行一次、过期接管后旧owner不能写、优雅退出重入队与取消保护；Server typecheck通过。未进行真实数据库部署/迁移，也未覆盖整个 videogen/TTS 生成队列或真实多进程压力。
- [ ] 验收：未批准镜头时合成被拒；单镜重生不改变其他 scene；恢复后审核状态/资产身份不丢失。

P1 代码级定向验证：`pnpm -C apps/server exec vitest run src/videogen/videogen.service.test.ts`（16 项）通过；`pnpm -C apps/web exec vitest run src/stores/videogen-jobs-store.test.ts src/components/editor/ai-studio/RenderJobChip.test.tsx`（11 项）通过；server/Web typecheck 与 `git diff --check` 通过。覆盖实际 `execute` 在未审核时不触发 compose、批准以 fingerprint 绑定素材、变更单镜后其余已批准镜头保留、旧take在job目录内先复制归档且可从UI定位、外部路径不给安全预览/不允许直接批准、项目列表可恢复可见但待审任务不自动排队。controller集成、真实预览播放、浏览器E2E、重启恢复及真实480p/eval/upscale仍未验证，最终验收保持未完成。
P1 增补：720p upscale gate 的独立服务测试 `pnpm -C apps/server exec vitest run src/videogen/video-postprocess.service.test.ts`（5 项）通过，Server typecheck通过；测试用FFmpeg/ffprobe stub，不代表真实文件尺寸/时长/音视频播放或 `eval` 输出验收。

## P2 — HTML PPT 与数字人模式

- [x] 明确 HTML slide spec、允许的模板/资源、字体 fallback、画幅、安全区、动画与每页时长；详见 `docs/html-slide-spec.md`，v1.0静态、不接外链，模板/结构固定，所有输入受限并转义。
- [ ] 技术 spike 验证预览与导出使用同一 spec、固定分辨率可重复、文字不溢出、小窗不遮挡要点。
- [x] 完成结构级 renderer prototype：`renderHtmlSlideDocument()`从版本化spec生成固定viewport、脚本/外部资源禁用的独立HTML，确定性、输入边界与注入转义有单测；这不等价于浏览器像素级验收或生产视频导出。
- [ ] 评估本地渲染器与 M6 适配；不假定当前环境已装渲染依赖。
- [ ] 只有 deterministic export 与安全检查通过后才启用模式；失败不得静默降级成幻灯片视频。
- [ ] 验收：固定测试 deck 逐页图像对照、字体/溢出检查、输出文件播放与 ffprobe。

## P3 — 项目、任务中心与存储

- [ ] 统一稳定 `creativeTaskId`，关联 project、workflow、mode、checkpoint、scene/segment、take 与 asset。
- [ ] 完成所有工作流的Task Center scene/segment/take深链与稳定身份关联；新增task不重置其他草稿/运行任务。当前仅有TTS当前segment/revision定位切片（见下），不含完整历史take恢复。
- [x] 已完成较窄的当前项目视频/TTS job ID 级定位：Task Center传递真实任务，目标可绕过新会话 cutoff 并高亮滚动；跨项目拒绝，加载单个视频job不清空其他任务。证据：`TaskCenterPanel`、`AIStudioPanel`、`TtsJobsCard`、`videogen-jobs-store`、`ServerChatThread`及相邻TTS/分镜测试共7个文件、52项通过；Web typecheck与`git diff --check`通过。
- [x] 新增TTS job→当前审核段的窄target定位：统一任务API只从持久job input提取并安全过滤`segmentId/sourceRevision/takeId`；AI Studio精确匹配段与可选文本revision后滚动/高亮，独立检查take是否仍是当前take；找不到对应段时明确报告，不跳转到相似段。Task Center定位TTS job时切回音频审核模式。验证：`TasksController`/render lease 3 files、11 tests；Web `AIStudioPanel`/`ReviewedTtsSegments`/`TextToSpeechPanel` 3 files、39 tests；Server/Web typecheck通过。未实现完整历史take内容恢复、视频scene深链或稳定跨工作流`creativeTaskId`。
- [x] 完成 additive-first 迁移设计：`docs/ai-studio-data-migration.md` 记录当前实现基线、兼容读写、原子版本写入门禁、备份恢复、建议开关、409恢复与无破坏性回滚步骤。仅设计完成；未实现开关/迁移、未执行 backfill/备份或生产操作。
- [x] 项目版本写入采用窄原子化切片：create/update/restoreVersion 将 project snapshot 与 version snapshot 放在同一 DB transaction；update 在 project row lock 内检查 `baseVersion`，同版本并发竞争测试仅允许一个成功、另一个返回409。证据：`projects.service.test.ts` 8项通过、Server typecheck通过。竞争测试使用fake transaction；真实PostgreSQL并发与rollback仍未验收。
- [ ] 对 IndexedDB 配额、缺失 Blob、文件句柄权限过期与服务端版本冲突提供明确恢复路径。
- [ ] 验收：新建、切 tab、刷新、服务重启及项目版本冲突均不会静默丢草稿/任务/媒体。

## P4 — 免费模型、M6 调度与发布门禁

- [x] 服务端文本 LLM 入口限制到官方 `opencode.ai` 与 `*-free`：账号发现不探测/保留非 OpenCode provider，client路由拒绝付费/未知模型，`/llm/models` 和 `/llm/connection` 不暴露付费模型；编排器的直接 LangChain 入口增加同样的host/model gate。定向测试：`pnpm -C apps/server exec vitest run src/orchestration/orchestration.service.test.ts src/llm/opencode-free-models.test.ts src/llm/opencode.client.test.ts src/llm/models.controller.test.ts`（4 files、42 tests passed）；`pnpm -C apps/server typecheck` passed。静态检索确认服务端唯一 `ChatOpenAI` 构造位于受gate保护的 `orchestration.service.ts`，其余文本调用通过 `OpencodeClient`。未代表全服务功能或运行态provider配置验收。
- [x] ComfyUI MCP代码入口强制获取全局GPU锁：源码移除`acquireGpuLock`输入开关，并用调用handler时仍传旧`false`的测试证明不会绕锁；Server锁heartbeat遇一次owner文件写入失败会继续重试。证据：MCP compose/GPU lock 5项、Server `gpu-resource-lock.service.test.ts` 6项通过；MCP与Server typecheck通过。未执行重型生成或多进程队列验收。
- [ ] 运行态ComfyUI MCP工具清单仍暴露旧`acquireGpuLock`可选参数；源码与运行注册不一致，需host重载后复查工具schema与GPU锁行为。当前会话无权执行host reload。
- [ ] ComfyUI/FastMetal/indexTTS2 遵守全局 GPU lock；检查持久队列、取消与过期 lease 恢复。
- [x] 仅完成 render 队列的持久 claim/lease 代码切片（见 P1）；这不证明 ComfyUI/FastMetal/indexTTS2 的 GPU lock 全链路或生产多进程队列已验收。
- [ ] ComfyUI 先实时 inspect/validate；如需安装/下载，先列明依赖与影响并另行征求确认，走白名单流程。
P4运行态检查：`comfy_inspect_env` 返回 `reachable=false`（`http://127.0.0.1:8188`），无设备信息；因此本次无法对当前ComfyUI执行工作流validate。未启动服务或安装/下载。
- [ ] 发布前串接质量门禁、版权检查、具体成片版本与平台/账号/标题/隐私确认；未授权不得提交或公开。
- [x] 完成发布门禁的代码级安全切片：未显式确认的请求只进入 `awaiting_manual_confirm`；视频任务发布要求审核通过、eval passed 且有 720p 发布版，切片需携带父任务 gate；确认时复核目标账号并从审计记录恢复标题/描述/标签/隐私等请求。Wizard 展示目标详情并要求版权/质量确认，旧记录缺请求详情时阻止确认。证据：Server `publish.service.test.ts` 13 项、Web Wizard/记录列表/RenderedVideoCard/publish store 4 文件 20 项通过；Server/Web typecheck 与 `git diff --check` 通过。未连接真实平台、未测试真实账号/发布状态；广义发布门禁仍未完成。
- [ ] 保存 publish record 并如实跟踪 `awaiting_manual_confirm`、published、failed 等状态；失败重试需再次确认。
- [x] 代码级验证 publish record 状态链：awaiting、published、failed 与显式确认重试均有服务端/界面测试；Server `publish.service.test.ts` 13 项、Web发布相关 4 文件 20 项通过，Server/Web typecheck 通过。使用 fake adapter，未验证真实平台状态同步。

## 最终验收与完成记录

- [ ] API/数据库迁移、单测、集成测试、Web typecheck、浏览器 E2E 均有真实执行证据。
- [ ] 验收 3 个主入口、两种视频模式、4000 字目标、逐镜/逐段审核、fresh take、恢复/自动保存、480p→720p、free-only、GPU lock 与发布确认。
- [x] 更新 `docs/ai-studio-rebuild-plan.md` 与本 TODO 的实施状态、验证环境、命令/退出码、未完成风险；全workspace `pnpm test`与`pnpm typecheck`退出码及E2E缺Chromium阻塞均已记录。其余最终验收项仍未完成。

最终验收补充：尝试运行根目录 `pnpm test:e2e`，但 Playwright Chromium 可执行文件缺失而未能启动；依赖安装未获授权，因此未安装浏览器。该脚本目前只覆盖 `apps/studio/e2e/effect.spec.ts`（Effect UI），并非 AI Studio 改造的浏览器验收。

全workspace回归记录：本轮根目录 `pnpm test`（`pnpm -r test:run`）退出码0；Server 80文件491通过/1跳过、Web 238文件1338通过/7跳过、Core 211文件1541通过/20跳过，其他有测试脚本的workspace均通过。根目录 `pnpm typecheck`（14/15 workspace projects）全部通过。该回归不替代浏览器E2E或真实ComfyUI/TTS/渲染/平台验收；因此最终验收项保持未勾。

