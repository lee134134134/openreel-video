# 工作流与操作页面改造 TODO

> 状态：改造方案 / 待排期
> 审查日期：2026-12-27
> 已加载技能：`ai-fde-hub-master`、`technical-validation`。约束：以可追溯证据区分事实与推断；未运行的 UI/API/测试不得标成实测；不绕过现有工作流路由和质量门禁。
> 范围：OpenReel 全项目工作流与操作页面；重点检查 Web 编辑器中的入口分类、按钮交互、任务状态展示，以及支撑这些体验的后端接口。
> 证据等级：本文是基于仓库代码和现有文档的**静态审查**。未启动服务、未在浏览器实测、未调用 API 或运行测试；文中“现状”均为代码可见事实或据此提出的设计判断，不代表运行态验收。

## 1. 目标与改造边界

### 目标

- 让用户按“我要完成什么”进入工作流，而非在编辑能力、素材类型、AI 模式和项目页面之间猜入口。
- 为视频、TTS、数字人、参考复刻、渲染、发布等耗时操作提供一致的进度、错误、继续处理和结果回看体验。
- 按职责收敛重复入口，保留必要的上下文快捷入口；避免重复建设后端任务系统或合并已有领域执行 API。
- 让服务状态、任务状态和能力降级如实展示；未知或未接入的数据不得伪装为成功、进度或指标。
- 先以兼容方式改造，再按已有弃用机制逐步清理旧入口和旧 API。

### 本次不做

- 不重做 videogen、TTS、render、publish 等领域的核心生成/执行流程。
- 不在没有产品验证的前提下删除现有功能、历史任务或兼容路由。
- 不把已有去重计划中的具体工作重新编号、复制为第二套实施计划。
- 不将静态审查结论描述为 UI 实测、接口实测或测试通过。

## 2. 页面、工作流与服务现状地图

| 层级 | 当前代码/接口证据 | 观察与待验证点 |
|---|---|---|
| Web 顶层页面 | `apps/web/src/hooks/use-router.ts`：`welcome/editor/new/templates/recent/share/motion` | 页面路由与编辑器内部工作模式是两套概念；需确认用户能否理解“页面、项目、工作区”的关系。 |
| 编辑器工作区 | `apps/web/src/components/editor/EditorInterface.tsx`：剪辑 / AI 创作 / 审片；模式状态在组件本地管理 | 模式、聊天面板及左侧/工具栏入口可能互相切换；需验证状态是否一致、是否会丢失上下文。 |
| 左侧资产区 | `apps/web/src/components/editor/AssetsPanel.tsx`：媒体、文字、字幕、图形、特效、转场、AI 电影、配方、项目模板；默认 tab 为 `ai`（约 L648） | 素材类型、编辑功能、AI 创作目的混在同一导航层。 |
| AI 电影入口 | `apps/web/src/components/editor/AIGenTab.tsx` | 主要是跳转 AI Studio、字幕和口播快捷按钮；与右侧工作室形成重复入口。 |
| AI 工作室 | `apps/web/src/components/editor/AIStudioPanel.tsx` | ChatModeSwitch（AI 编辑/AI 工作室）后再选四个创作工作流，层级较多；AI rail 也能打开 AI 编辑对话。技能按钮名称可能让人误以为控制必需路由技能，实际只影响附加 skill prompt。 |
| 四个主要创作流程 | 视频生成、文章转语音、数字人视频、爆款复刻 | 是已有的主业务分类，应保留并围绕工作目标优化，不额外再造一套并行分类。数字人视频内有 PPT 数字人、数字人成片、真人出镜三种模式。 |
| Inspector | `apps/web/src/components/editor/AiTab.tsx`、`clip-tabs.config.ts` | Inspector 的 AI 标签混有项目级字幕/功能和片段级操作；字幕又在资产区出现，需区分“当前片段操作”与“项目级工作流”。 |
| 爆款复刻输入 | `ReferenceLibraryPanel.tsx` | 有手填参考视频路径等输入方式；改为选择已有素材/上传引用/项目素材，并提供校验与预览，避免要求普通用户输入本机路径。 |
| 任务聚合 | `apps/server/src/tasks/tasks.controller.ts`：`GET /api/tasks` 聚合 videogen、render、publish | 当前未包含 TTS/script jobs；render 仅读取前 100 项，整体限制 100 项；未发现前端调用，`docs/server-api.md` 未记录该端点。publish 进度用固定状态映射，不是实测进度。建议扩展既有聚合查询，不另建 `/operations`。 |
| 服务健康 | `apps/server/src/health/health.controller.ts`、`AIStudioPanel.tsx` | `/api/health` 的 `ok` 固定为 true，同时另报 ffmpeg、db 等字段；UI 连接点只根据 `health?.ok` 着色，可能把部分依赖故障显示成完全可用。 |
| 领域 API | `apps/server/src/videogen/videogen.module.ts`、`tts/tts.module.ts`、`reference/reference.controller.ts`、`render/render.module.ts`、`publish/publish.module.ts`、`projects/projects.controller.ts`、`skills/skills.controller.ts` | 领域执行路由已覆盖主要能力；问题重点是任务查询、状态表达、错误约定、文档与 UI 对接，而不是合并所有执行接口。 |
| 错误与兼容 | `apps/server/src/common/legacy-api.ts`；项目/发布接口存在不同错误返回形式 | 已有 Deprecation/Sunset/Link 和 `OPENREEL_LEGACY_API=0`，应沿用；统一错误 envelope 时保留 HTTP 状态及领域错误语义。 |
| 发布指标 | `apps/server/src/publish/publish.module.ts`（约 L61-L77） | views/likes/comments/shares 为 null，且标注 metrics adapter 待接入；前端必须显示“暂不可用/未接入”，不能展示为 0 或可用指标。 |

### 相关文档

- `docs/功能去重与入口收敛改造计划.md`：已有入口/API 去重目标、阶段与验收；本 TODO 只补充跨工作流 IA、任务生命周期、服务就绪及统一 DTO 等主题。实施前先核对其最新状态，避免重复执行已完成项。
- `docs/server-api.md`：现有规范 API 说明；本计划要求把任务查询/就绪状态/错误约定补入文档，并与实现保持一致。
- `skills/skill-routing.json`、`apps/server/src/llm/workflow-skills.ts`：工作流技能路由。UI 改造不得绕过或替代后端强制路由技能。
- `skills/video-director/SKILL.md`、`docs/gpu-resource-lock-protocol.md`：视频工作流硬边界与重型任务串行约束。

## 3. 建议的目标操作模型

### 导航原则

1. **顶层以用户目的组织**：项目/编辑器是工作上下文；AI 创作入口呈现四条主流程；模板、最近项目、分享等属于项目/资源导航。
2. **素材区只放可用于当前项目的资产与编辑工具**：媒体、文字/图形、字幕、特效/转场等按编辑用途组织；AI 创作流程不再作为一个“素材类型”伪装在资产分类中。
3. **上下文快捷入口可保留，但必须指向同一流程状态**：例如当前片段的字幕快捷操作可跳到项目字幕工作流并带入片段/时间轴上下文，不另开一份互不关联的任务。
4. **减少模式套模式**：评估是否将 AI 编辑对话与 AI 创作工作流合并成一个清楚的 AI 工作区；若保留两个模式，必须说明各自用途、记忆当前选择，并能无损切换。
5. **一次操作只有一个主按钮**：主操作用明确动词表达（生成/预览/开始渲染/继续/重试），次操作收进菜单；禁用态说明前置条件。
6. **草稿与任务分离**：新建创作应创建可命名/可恢复的草稿，不应静默清除对话、大纲和已生成资产；历史任务可查看，不应被“新建”动作覆盖。

### 建议的全局任务生命周期

`准备输入 → 校验依赖/参数 → 提交任务 → 排队/运行 → 完成/失败/取消 → 查看结果或错误 → 继续、重试、导出或进入下一阶段`

- 全局任务中心负责跨领域**查询、筛选、状态和导航**，领域 API 仍负责创建、取消、重试、详细信息、评估、升级、发布等各自动作。
- 只有后端明确支持的操作才展示为可用动作；不支持时隐藏或解释，不根据 UI 推测能力。
- `progress` 不可得时使用 `null`/“处理中”，不得将未知值伪造成 50%。
- 状态统一不代表抹平领域差异；任务条目需能回到原领域详情页及项目、草稿、素材上下文。

## 4. 分阶段 TODO

每项完成时补充 PR/提交、验证证据与实测环境。`[ ]` 表示尚未实施或尚未验证。

建议实施顺序：先做 P0.1 入口/按钮基线 + P0.6 健康语义 + P0.4/P0.5 任务契约（先定数据与状态）→ P0.2/P0.3 入口与草稿 → P1.1 任务中心 → P1.2-P1.6 交互细化 → P2 文档/迁移/验收。避免先改 UI 再反推契约导致返工。

### P0 — 统一入口与可靠状态（先解决误导/丢状态）

- [ ] **P0.1 建立可验证的页面与入口基线**（产品/设计 + Web）
  - 静态审计草案：`docs/操作页面入口与按钮审计.md`（待浏览器走查补实测）。
  - 对 welcome、editor、new、templates、recent、share、motion 及编辑器内剪辑/AI/审片做入口清单；逐项记录用户目标、来源按钮、目标页面/面板、需要保留的上下文、重复入口。编辑器外页面也要记录主 CTA、次 CTA、空状态、错误/加载状态与维护级别（主链路优化或仅兼容维护）。
  - 产出按钮/动作审计表：按钮名、所在页面/面板、触发的 API 或本地动作、前置条件、loading/disabled 文案、成功/失败反馈、是否需确认、是否可重复提交/是否幂等、失败后恢复入口。优先覆盖 `新创作`、`生成/重新生成/继续`、`提交任务`、`取消/重试`、AIGenTab “打开 AI Studio”跳转卡、字幕识别/烧录、发布确认等高频动作。
  - 在浏览器验证窄屏/桌面、刷新、返回、打开新草稿、切换工作模式与面板时的实际表现。
  - **验收**：形成入口矩阵、状态转移图和按钮/动作审计表；关键任务至少由未参与实现的用户/评审完成走查；任何“只改变面板但丢掉当前流程”的路径有明确修正或产品决议。

- [ ] **P0.2 定稿一级信息架构并去掉分类混层**（产品/设计 + Web）
  - 明确项目导航、编辑器工作区、资产区、AI 工作流、任务中心的边界。
  - 从资产类型导航中移出“AI 电影”创作目的入口；主 AI 流程使用统一入口，旧快捷入口迁移为上下文动作或兼容跳转。
  - 分开项目级字幕/创作和 Inspector 当前片段级操作，避免相同名称下操作范围不清。
  - **验收**：同一目标不出现多个内容不同、状态不共享的主入口；每个入口有唯一目标与上下文说明；旧链接/入口迁移不丢项目和片段上下文。

- [ ] **P0.3 保护创作草稿和任务上下文**（Web + API）
  - 检查 `AIStudioPanel` 的 `startNewChat()` / `startNewConversation()` 行为及 session 创建失败、刷新、切换项目时的状态。
  - 将“新创作”定义为新建草稿/会话，不静默清除未保存对话、大纲、成片或可续跑任务；离开前提示仅针对未保存内容。
  - 明确草稿数据归属与恢复策略：草稿 ID、所属 `projectId`/workflow、存储位置（前端本地持久化或服务端 session/记录）、恢复入口、跨设备/刷新行为、过期或清理规则；避免仅存在内存态。
  - **验收**：新建后旧草稿仍能重新打开；刷新和 API 创建失败有明确状态；草稿与任务可按项目/会话回链；不得删除或覆盖历史任务/资产。

- [ ] **P0.4 将既有 `GET /api/tasks` 建成跨领域任务查询契约**（API + Web）
  - 盘点 videogen、render、publish、TTS、script 等任务源和领域详情链接；明确哪些是异步任务、哪些是草稿/同步请求，不混为一类。
  - 扩展既有聚合端点覆盖约定范围；支持游标分页、筛选（领域/状态/项目/时间）、排序、稳定分页边界。替换当前固定取前 100/最终截断造成的遗漏风险。
  - 保留领域创建/取消/重试/详单 API；聚合结果仅提供 `availableActions` 等后端确认过的能力，不统一代理执行。
  - 明确关联字段与更新策略：按实际存在能力提供 `projectId`/`workflowId`/`draftId`/`sessionId`/`detailUrl`；定义轮询间隔、页面不可见时退避、手动刷新、是否复用现有 videogen events/SSE。暂不支持实时推送的领域必须标明为轮询，不得假装实时。
  - 明确查询范围与权限：默认按当前项目/工作区或用户可见范围返回，不泄露其他项目任务；分页与筛选参数需有上限和校验。
  - **验收**：API 文档包含请求/响应/schema、分页和空状态；跨领域样例均可正确回链；前端不再维护与服务端不一致的重复任务总表；分页翻页无重复/漏项；轮询/刷新策略不会造成明显重复请求或状态闪烁。

- [ ] **P0.5 统一任务状态和真实进度语义**（API + Web）
  - 定义通用状态（queued/running/succeeded/failed/cancelled 等）与领域原始状态映射；保留 `sourceStatus` 供诊断/兼容。
  - 用 `progress: number | null` 表示真实进度或未知；移除根据 publish 结果硬编码 1/0/0.5 的伪进度。需估算时标注为阶段而非百分比。
  - 返回 `createdAt/updatedAt/startedAt/finishedAt`（可空）、简明状态说明、脱敏错误摘要、详情 URL、项目/工作流关联及可用动作。
  - **验收**：用 queued、running（有/无进度）、成功、失败、取消的 fixture/真实 API 响应验证渲染；未知进度不出现进度条百分数；失败可定位具体领域错误。

- [ ] **P0.6 明确服务在线与工作流就绪状态**（API + Web）
  - 设计 liveness/readiness 或能力矩阵；进程存活与 ffmpeg、数据库、LLM、ComfyUI、indexTTS2 等依赖可用状态分开。只提供有真实探针支持的能力，不把未探测项当作健康。
  - UI 按所选工作流展示需要的依赖：可用、降级、不可用、未知；给出检查时间、对当前操作的影响与恢复建议。
  - **验收**：模拟单一依赖故障时服务存活仍可区分，相关工作流阻止或提示正确；不相关功能仍可用；连接点不再只用 `health.ok` 代表全部能力。

- [ ] **P0.7 统一错误 envelope 与用户可读错误**（API + Web）
  - 盘点 Nest 异常及 `{error:'not_found'}`、`{error:'unknown_connector'}` 等现有返回；定义一致的机器可读错误码、message、request/correlation id、可重试标记（若可确定）与可选 field errors。
  - 保留正确 HTTP 状态与领域错误码；不回传密钥、内部堆栈或敏感路径。前端为校验错误、权限/配置错误、依赖不可用、可重试执行失败提供不同处理。
  - **验收**：契约测试覆盖至少 400/401/403/404/409/422/5xx 适用场景；前端能显示可行动文案并保留诊断 id；敏感信息扫描通过。

### P1 — 统一日常操作体验（减少跳转、支持继续处理）

- [ ] **P1.1 实现统一任务中心 UI**（Web）
  - 提供运行中、需要处理、已完成/失败等视图；按流程/项目/状态过滤；支持分页、空态、加载态、错误态。
  - 任务卡片显示名称、领域、关联项目/草稿、真实状态/进度、最近更新时间和下一步；可进入原有详情页。
  - 重试/取消等按钮按 `availableActions` 与确认级别显示；不可逆/对外发布继续要求明确用户确认。
  - 统一面板五态展示：`loading`（骨架/占位）、`empty`（可执行下一步引导）、`error`（可重试与诊断信息）、`partial`（部分数据源失败但不阻塞其余信息）、`stale`（数据过期/正在刷新）。长文本、路径、时间、时长、文件大小需有一致格式与截断规则。
  - **验收**：以 P0.4 的契约集成；多个工作流任务可同时查找且不会误导为单一执行队列；详情、返回筛选和刷新后上下文稳定；五态在窄屏和桌面端均可理解且不遮挡主操作。

- [ ] **P1.2 收敛 AI Studio 的模式与标签交互**（Web + 设计）
  - 评估 `ChatModeSwitch`、四流程标签、AI rail 对话入口及编辑器工作模式是否能减少为清楚、稳定的一组导航；明确 AI 编辑对话与结构化创作的区别。
  - “创作技能”按钮改成准确命名/说明（它控制附加提示，不替代必需技能路由）；不允许 UI 提供绕过后端强制技能的暗示。
  - **验收**：从任一入口进入流程后，当前工作流、项目和草稿保持一致；切换不会清空内容；新用户可正确区分聊天、结构化创作和剪辑操作。

- [ ] **P1.3 改善四条流程的输入与前置校验**（Web + API）
  - 视频生成、文章转语音、数字人视频、爆款复刻使用一致的“输入—校验—开始—任务—结果”节奏，同时保留各流程专属字段。
  - 爆款复刻提供项目素材选择/上传引用/可访问性校验与预览，不要求手填本地文件路径；提交前明确参考素材与隐私/版权注意项。
  - 按服务就绪状态与请求 schema 在提交前给出可修复的缺项提示；服务端仍负责权威校验。
  - **验收**：每种模式有成功、缺少必填项、依赖不可用、任务失败的 UI/API 测试；非法路径/无权素材不能被误报为已导入。

- [ ] **P1.4 统一字幕入口与操作范围**（Web）
  - 梳理 `AssetsPanel` 字幕中心与 Inspector `AiTab` 字幕能力；确定项目级字幕制作/对齐/烧录入口，以及当前片段快捷编辑入口。
  - 快捷入口传递项目、时间轴及片段上下文，统一呈现字幕当前版本和烧录状态。
  - **验收**：用户能辨认操作作用范围；不会产生两份互不关联字幕；保留既有字幕安全区、行数、时间单调和烧录失败显式降级要求。

- [ ] **P1.5 统一按钮与反馈规范**（设计系统 + Web）
  - 统一主/次/危险按钮、加载/排队/禁用/成功/失败状态、确认对话框、toast 与就地错误提示。
  - 对长任务采用“已提交 + 任务链接”，避免按钮长期旋转或让用户重复提交；幂等/重复提交行为由 API 契约明确。
  - 为 P0.1 审计出的高频按钮补齐交互规格：禁用原因可见、双击/连点防抖或服务端幂等键、进行中可取消性明确、成功后下一步可见（查看任务/预览/插入时间线/下载）、失败后保留输入并给出重试入口。
  - **验收**：关键表单有防重复提交；键盘可达、焦点和屏幕阅读器状态可理解；按钮文案描述动作及影响；同类动作在不同面板的命名、位置和反馈一致。

- [ ] **P1.6 补齐指标与降级状态展示**（Web + API）
  - views/likes/comments/shares 等 adapter 未接入时显示“暂不可用/尚未接入”，不显示为 0；区分真实的零值与 null/未知。
  - **验收**：null、0、接口错误三种情况视觉与辅助文本不同；不产生误导性发布成效结论。

### P2 — 可维护性、兼容迁移与体验验证

- [ ] **P2.1 将新增契约纳入 API 文档和自动化校验**（API）
  - 更新 `docs/server-api.md`，记录任务查询、就绪状态、错误 schema、状态映射、兼容性与示例。
  - 增加 DTO/schema、控制器集成与契约回归测试；确保 OpenAPI/类型生成（若项目当前机制支持）与运行时一致。
  - **验收**：CI 可检测文档/契约漂移；前后端在同一类型定义或可验证 schema 上对齐。

- [ ] **P2.2 迁移旧入口及兼容 API**（Web + API）
  - 对照 `docs/功能去重与入口收敛改造计划.md` 更新已完成/未完成状态；通过遥测或审计确认旧入口调用量后再安排移除。
  - 使用现有 `legacy-api.ts` 的 Deprecation/Sunset/Link 和 `OPENREEL_LEGACY_API=0`，按版本迁移并保留必要回退窗口。
  - 明确跨端边界：Web 为主改造面；`apps/desktop` 仅做入口/状态展示兼容并复用同一契约；`apps/image`、`apps/studio` 保持冻结，不新增入口或并行任务系统。
  - **验收**：新入口已覆盖旧用例；无未迁移客户端依赖证据；关闭 legacy 开关时规范路由正常、旧路由得到明确响应；冻结包无新增重复入口。

- [ ] **P2.3 完成端到端与可用性验收**（QA + Web + API）
  - 覆盖四条主流程及字幕、渲染、发布等后续步骤；检查跨页面跳转、刷新恢复、历史任务、失败恢复、服务降级、权限和窄屏。
  - 对 GPU/ComfyUI/indexTTS2 等长任务遵循现有 GPU 锁与串行约束；测试不通过不得并行制造重型任务。
  - **验收**：附浏览器/接口测试结果、环境与版本、截图或录屏、任务状态证据；区分自动化与人工走查，不以静态代码审查代替。

## 5. 建议的 DTO 草案（待与现有 schema 对照）

以下是**设计方向，不是现有实现承诺**。实施前先检查现有 DTO、状态字段与消费者，采用兼容演进。

```ts
type ReadinessState = "ready" | "degraded" | "unavailable" | "unknown";

interface WorkflowReadiness {
  checkedAt: string;
  service: ReadinessState;
  capabilities: Array<{
    id: string;
    state: ReadinessState;
    requiredFor: string[];
    message?: string;
  }>;
}

interface UnifiedTask {
  id: string;
  domain: "videogen" | "tts" | "render" | "publish" | "script" | string;
  kind: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | string;
  sourceStatus?: string;
  progress: number | null;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  projectId?: string;
  workflowId?: string;
  draftId?: string;
  sessionId?: string;
  title: string;
  detailUrl: string;
  error?: { code: string; message: string; retryable?: boolean } | null;
  availableActions: string[];
}

interface ApiError {
  error: {
    code: string;
    message: string;
    requestId?: string;
    retryable?: boolean;
    fieldErrors?: Array<{ field: string; code: string; message: string }>;
  };
}
```

建议聚合查询端点仍使用 `GET /api/tasks`，分页/筛选参数与响应形状需结合仓库现有 API 约定确认。任务详情及变更动作继续回到原领域 API；readiness 端点命名与探测范围需在实现前决定。错误 envelope 草案不得改变语义 HTTP 状态或泄露内部异常。

## 6. 总体验收清单

- [ ] 页面、工作区、资产、AI 创作、字幕和任务中心有清晰的入口职责图；重复入口共享状态或被转为上下文快捷操作。
- [ ] 四条主创作流程和必要的剪辑/字幕/渲染/发布后续操作均有用户目标、前置条件、成功与失败路径。
- [ ] 新建草稿、切换模式、刷新和返回不会静默丢失对话、素材、项目上下文或可继续任务。
- [ ] 全局任务查询覆盖纳入范围的领域，分页完整；未知进度为未知；操作能力来自后端事实。
- [ ] 服务在线、依赖就绪、工作流可执行三种状态不会混淆；依赖未探测时明确显示未知。
- [ ] API 错误有稳定机器码和安全的可读信息；前端提供可行动反馈；兼容路由按现有弃用策略迁移。
- [ ] null 指标和缺失能力明确降级；不将未知展示成 0、成功或已完成。
- [ ] 验证报告标明环境、版本、命令/API/测试和证据；静态审查、自动化测试与人工 UI 走查分别记录。
- [ ] 体验指标有实测基线与复测结果（不凭静态审查声称改善）：主流程发起点击步数、重复提交/重复任务数、失败后可恢复率（能找到详情/重试）、“健康但不可用”误报数、关键页面死按钮/静默失败数。

## 7. 实施前需确认/验证

- [ ] 对照既有去重计划的最新进度，标记哪些任务已经完成或正在实施。
- [ ] 通过真实服务调用确认 `/api/tasks` 当前字段、调用方、性能与遗漏任务范围。
- [ ] 检查各任务源的真实进度、取消/重试能力和数据保留策略；不能提供的动作不纳入统一中心。
- [ ] 通过浏览器实测 `EditorInterface`、`AssetsPanel`、AI Studio 与 Inspector 的入口和状态行为。
- [ ] 由产品/设计确认是否保留独立“剪辑 / AI 创作 / 审片”模式，以及 AI 编辑对话和 AI 工作室的边界。
- [ ] 确认 readiness 所需探针和故障语义；未实现探针前不承诺相关能力状态准确。

## 8. 执行记录（静态落地，2026-12-27/28）

> 说明：以下为代码/文档/本地单测层面的静态落地记录。未启动服务、未浏览器实测、未做真实 API 联调；涉及产品决策/运行环境的项仍需人工确认。复选框保持 `[ ]`，避免冒充实测验收通过。

- **P0.1/P0.2（部分静态完成）**：新增 `docs/操作页面入口与按钮审计.md`（入口/按钮静态审计、关键状态转移表、产品决策待确认）；TODO P0.1 引用该文档；`AIGenTab` 文案澄清“项目字幕”“数字人/配音”；`AiTab` 增加项目级字幕/片段编辑作用域说明。未完成：浏览器走查、状态转移实测、IA 重构与入口去重（需产品决策）。
- **P0.3（部分）**：AI Studio “新建对话”归档/恢复上次对话（本地 store）、确认提示（前序轮）。
- **P0.4/P0.5（部分）**：`GET /api/tasks` 扩展为 `{items,nextCursor}` + domain/status/projectId/limit/cursor + videogen/render/publish/tts 聚合 + 统一状态/`progress:null` 语义；`server-api.md` 已补文档（前序轮）。未完成：真实 API/分页/消费者兼容联调。
- **P0.6（部分）**：`/api/health` 增加 readiness/capabilities（db/ffmpeg 探测，llm 配置态，indextts2/comfyui 显式 unknown）；AI Studio 状态点区分离线/降级/就绪/未知（前序轮）。未完成：更完整探针与按工作流阻断提示验收。
- **P0.7（部分）**：全局 `DatabaseExceptionFilter` 统一 HttpException envelope（保留字段，补 code）；projects/publish/files/reference/uploads 错误语义修正；Web `ServerApiError` 归一化 code/message；`server-api.md` 补充 uploads 400 `missing_file` 与 `GET /api/uploads/check`。单测：`database-exception.filter.test.ts`、`files.controller.test.ts`、`projects.controller.test.ts`、`publish.controller.test.ts`、`reference.controller.test.ts`、`storage.service.test.ts` 等通过（本地）。未完成：真实端点 400/401/403/404/409/422/5xx 集成契约回归；uploads 404->400 外部客户端影响观测。
- **P1.1（部分）**：任务中心最小 UI（筛选/仅当前项目/分页/刷新/自动刷新+退避/过期数据保留/API JSON 详情/复制ID/复制链接/已映射动作 cancel+retry 二次确认/领域级“打开工作流” videogen->video、tts->article/“打开发布中心” publish->publishCenter + toast 说明非精确定位）。未完成：具体任务/草稿定位、SSE 推送、render 无 studio tab 回链、动作矩阵与后端实测对齐。
- **P1.3（部分）**：爆款复刻补上传、已上传选择、清除、服务端+浏览器可访问性检查、内联预览、浏览器元信息（时长/分辨率）、素材信息面板、筛选/日期/扩展名显示、防重提/确认/禁用、路径风险提示。未完成：缩略图/按项目归属（需上传元数据/后端字段扩展）、服务端更完整探测、独立元信息面板更丰富字段。
- **P1.4（部分）**：AIGenTab/Inspector AiTab 文案澄清作用域。未完成：Inspector/Assets 字幕归属与状态真实重构（需产品/交互决策）。
- **P1.5（局部）**：爆款复刻删除确认+防重入、出片前确认、任务中心复制/动作确认、发布记录确认/取消/防重入。未完成：全仓高风险按钮全覆盖。
- **P1.6（局部）**：发布记录处显示“效果指标：暂未接入…”不展示占位数值。未完成：独立 metrics UI/适配器（产品落点+后端数据）。

**本地验证汇总（静态/单测）**：web `tsc --noEmit` 多次通过；server `tsc --noEmit` 多次通过；server vitest 通过的相关测试包括 `src/storage/files.controller.test.ts`、`src/storage/storage.service.test.ts`、`src/common/database-exception.filter.test.ts`、`src/projects/projects.controller.test.ts`、`src/publish/publish.controller.test.ts`、`src/reference/reference.controller.test.ts`、`src/common`、publish 相关测试（详见各轮记录）。未启动服务/浏览器/真实 API。
