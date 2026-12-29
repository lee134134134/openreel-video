# AI 工作室三入口整合与逐项审核改造方案

- 文档状态：实施规划（不是已实现功能的说明）
- 审查日期：2026-12-29
- 目标：把 AI 工作室收敛为「视频生成 / 音频生成 / 爆款视频复刻」三个核心入口，同时保留现有底层工作流/API 的可迁移兼容性。
- 本次范围：只读代码与环境审查后形成方案；不改业务代码、不生成媒体、不安装/下载依赖、不发布。
- 已加载技能：`ai-fde-hub-master`、`technical-validation`、`article-to-video-script`、`article-to-spoken-script`、`editing`、`render`、`publish`、`quality-gate`。

> **重要范围说明**：审查时工作树已有 18 个 modified files（`git diff --stat` 显示约 1310 insertions / 55 deletions）。本次没有编辑或覆盖这些改动。下文对工作树差异的描述仅为静态观察，不代表已合并、发布或通过测试；实施前应由项目负责人审阅这些现存差异，避免与新方案重复开发或误把未提交改动视为稳定现状。

## 1. 产品目标与决策摘要

### 1.1 三个核心入口

| 新入口 | 面向用户的任务 | 底层能力/旧工作流映射 |
|---|---|---|
| 视频生成 | 从主题/文章/Markdown 创建长视频；选「真实视频」或「数字人 + HTML 漂亮 PPT」模式；按镜头生成、逐镜审核、全部通过后合成 | 现有 video、PPT、presenter/live、render、editing；保留后端各自 API 与技能路由 |
| 音频生成 | 从文本/文章生成口播稿与音频；按段生成、逐段试听/审核、单段重生、插入工作区 | 现有 article→spoken script、TTS、reviewed segments、timeline mapping |
| 爆款视频复刻 | 参考视频分析、生成复刻方案与分镜，用户确认后再进入视频生成 | 现有 reference analysis/remix；沿用其分析记录与任务 API |

「数字人视频」和「文章转语音」从顶层 tab 收入视频/音频入口，不代表删除其功能或后端 API。Task Center、历史项目、深链接仍可跨入口定位具体任务。入口切换不得新建/重置正在运行的任务，也不得丢失草稿。

### 1.2 本方案建议采用的默认目标

- 中文长内容默认约 **4000 字、约 20 分钟**。这是产品默认值，不是精确时长保证；约 200 字/分钟只是规划估算，最终以实际试读/生成时长为准。现 `TextToSpeechPanel.tsx` 的 `ORAL_TARGET_CHARS=5000` 与用户目标不同，应改为可配置的默认值并对旧任务保留原始参数。
- 任务创建时分配独立 `creativeTaskId`，并关联稳定 `projectId`。每次单镜/单段重生创建新的 `takeId`/版本，不覆写历史资产。
- 视频逐镜准备、生成、审核；**所有镜头均明确批准后才合成 480p 审片版**。整片通过审核/eval 后才做 720p 发布版。
- 音频按段生成、审核和重生；仅最新明确选中的 take 可作为当前试听/插入工作区的来源。
- ComfyUI、FastMetal、indexTTS2 等重型任务遵循全局 GPU lock，串行执行、可取消、持久化检查点与重启恢复。
- 所有文本模型路由只允许 `provider=opencode` 且模型 ID 命中 `*-free` allowlist。模型列表里出现商业模型不等于允许使用。
- 自动发布只可在用户逐条明确授权后执行；不默认公开、不自动批量发布/重试。B 站可能需要用户在平台/App 完成手动确认。

## 2. 当前状态：事实、推断与待确认项

### 2.1 静态代码/文档证据（改造前审查基线；当前工作树增补见第 15 节）

1. `apps/web/src/components/editor/ai-studio/AIStudioPanel.tsx` 当前仍有四个 tab：视频生成、文章转语音、数字人视频、爆款复刻。工作树差异增加了部分「新增」交互：视频新建 chat/归档，文章触发 `startNewScript()`，presenter/remix 刷新当前页面状态。Task Center 目前偏向定位 workflow，不等于恢复某个具体 task/draft。
2. `apps/web/src/components/editor/inspector/TextToSpeechPanel.tsx` 目标字数为 5000；TTS 入口承担口播稿、音频、音频+BGM、数字人口播等多种模式，职责边界不清晰。
3. `apps/server/src/tts/tts.module.ts` 已有 TTS job 创建/查询、失败或取消任务的 retry、取消、重启恢复，以及长音频分段账本；job 与 chunk cache/ledger 使用 PostgreSQL。源码有一处 SQLite 注释过时，应在实现阶段顺手校正，不要把注释当作运行时数据库事实。
4. `apps/web/src/components/editor/inspector/ReviewedTtsSegments.tsx` 现有审核分段最多 280 字，状态存浏览器 localStorage；script hash 为 32-bit，段 key 为 `${index}-${text.length}`。同索引、同字数的不同文本可能碰撞；状态不是项目级服务端账本。
5. 已检查的 TTS retake 路径会把 `forceRegenerate` 传给后端 adapter；adapter 的显式 fresh retake 绕过共享 cache 读写并使用新 job 输出。`indextts2.adapter.test.ts` 有 fresh retake 单测。因此当前证据**不足以断言**用户听到旧音频就是 TTS chunk cache 的问题。
6. `videogen.module.ts` 已有整片 review、按场景编辑及单场景 regenerate；scene 状态含 pending/running/done/failed/locked，输出有 `clips.json` 检查点。现有 `reviewStatus` 是整片审核，不是逐镜用户批准记录；`locked` 也不能代表用户确认可用。
7. 编辑器自动保存位于 `apps/web/src/services/auto-save.ts`（约 30 秒周期、约 2 秒 debounce、最多最近 3 个快照）；其序列化会剔除 Blob、file handle 等。原媒体另由 `media-storage.ts` 按项目/媒体 ID 保存在 IndexedDB，恢复有 relink 逻辑；项目包可带媒体 Blob 与 manifest，但找不到媒体时可能要求用户重新关联。因此不能把「项目 JSON 有快照」等同于所有二进制资产必然可恢复。
8. `apps/web/src/services/server-ai/tts.ts` 的 TTS workspace ID 当前是浏览器 localStorage UUID，与编辑器 `projectId` 不统一；在 localStorage 不可用时有 `default` 回退。生成 job 不必然属于可恢复的 creative task。
9. `apps/web/src/components/editor/ai-studio/RenderedVideoCard.tsx` 已有下载、插入时间线及 YouTube/B 站发布入口。审查到的直发调用包含 `privacy:"public"` 和 `manualConfirm:true`；应将平台授权与质量门禁提升为发布前不可绕过的明确确认步骤，并检查状态记录，而不是把按钮/toast 视为已发布。
10. `POST /api/videogen/ppt` 当前是 Markdown → deck/narration/plan 的能力；契约包含一屏一观点及可选 presenter 角落小窗。不能据此宣称已有 HTML 幻灯片预览与确定性导出能力。数字人 lip-sync 的历史文档存在冲突，当前 Live UI 提示未配置；需实时复查，不以旧笔记作结论。

### 2.2 本次环境只读探测

- `GET http://localhost:4000/api/health`：当次返回 `ready=true`，DB/FFmpeg/LLM ready；设备 Apple M6 arm64、32GB；有效路由显示 `comfyui-forced`，环境中 `VIDEOGEN_ROUTE=comfyui` 覆盖了其他档位。该结果只表示当次健康接口状态，不证明整条生产链路可用。
- TTS 健康历史/当次探测显示 IndexTTS2 engine `indextts-2.5`、CPU、无 fallback；voices 数组为空。应向用户表达可用音色/克隆能力的真实状态，不伪装成已有音色列表。
- `GET /api/videogen/comfyui/environment` 当次返回 `fetch failed`；ComfyUI 服务当前不可达。不可据此推断节点未安装，也不可声称模板跑通。
- `/api/llm/models` 当前返回 `*-free` 与非 free 模型混合列表。当前策略不能依赖 UI 隐藏选项；服务端必须拒绝任何不在免费 allowlist 的选择。
- `skills/comfyui-autonomous/workflows/index.json` 静态记录（2026-12-26）把 `storyboard-first-frame`、角色一致性、upscale-detail 列为可用/有条件可用；角色一致性和 upscale 依赖 OpenPose SDXL ControlNet、`controlnet_aux`、IPAdapter、4x-UltraSharp 等，并受 GPU lock 约束。旧 `docs/local-stack.md` 对 M6/工作流的记述较旧，且本次环境探测失败；实际运行前要以 inspect + validate 为准。IndexTTS2 的 ComfyUI 节点模板仍不可用，长 TTS 应继续使用 HTTP/NestJS job/ledger 路径。

### 2.3 推断与待用户/团队决策

- 用户所述「局部重生仍听旧音频、新项目正常」更像会话身份、take/媒体引用或播放源未更新这一类状态链路问题，但这只是排查方向，不是已确认根因。
- HTML slide 的浏览器预览与视频渲染导出方式、页模板、字体和设备支持仍待技术 spike。不得预设特定浏览器自动化/渲染库已经安装或在 M6 可用。
- 默认 4000 字适用所有音频脚本还是只适用长口播，是否允许用户在创建任务时修改字数/时长，需产品确认。
- 是否必须在每个 scene 生成后立即人工审核（建议是）以及审核是否允许批量批准，需产品确认；默认逐镜明确批准，不用“全部生成完成”替代审核。
- 用户对“自动发布”的意图不覆盖安全门禁：仍需逐次选择账号、成片、标题/隐私并明确授权。

## 3. 信息架构与主要页面

### 3.1 工作室首页

顶部只展示三个主入口卡片和「最近项目/任务」：

1. **视频生成**：输入来源、模式、长度/字数、画幅、视觉风格、输出质量。
2. **音频生成**：输入文本/文章、口播稿是否先生成、语言/音色/速度/分段审核偏好。
3. **爆款视频复刻**：导入用户有权使用的参考内容，分析后生成复刻计划；开始生成视频前须用户确认计划。

公共导航：任务中心、项目历史、模型/本地环境状态、设置。每个正在运行的任务都应可从任意 tab 继续打开；tab 新建只是新建草稿/任务，不得静默覆盖当前任务。

### 3.2 创建任务向导

- **输入**：文本/Markdown、已有项目素材或授权参考视频；记录来源、版权/隐私提示。
- **配置**：目标约 4000 字/约 20 分钟（可调整）；16:9、24fps、720p 最终输出默认值；视频模式为「真实视频」或「数字人 + HTML PPT」；语言、音色、语速和发布意向。
- **预检**：本地/云端策略、后端健康、free 模型 allowlist、所需 ComfyUI 模板与资源、预计素材与磁盘空间。预检不自动安装或下载。
- **创建结果**：返回唯一 `creativeTaskId`、关联 `projectId`、输入快照版本；保存草稿并跳转到任务详情。

### 3.3 视频任务详情

左/主区域为逐镜清单与预览，右侧为场景属性/生成参数/错误诊断。每个镜头至少展示：

- 稳定 `sceneId`、顺序、时长、旁白文本、视觉描述、素材/提示词、连续性锚点；
- 当前 take 的缩略图/视频/音频、生成状态、失败原因、实际模型/模板和输出 asset；
- 「试听/预览」「批准」「退回并说明」「重新生成」；
- 重生保留旧 take 可比较，确认新 take 后才成为 current take。

审核栏清晰区分「镜头审核」与「整片审片」。所有镜头批准之后才启用 480p 合成；480p review/eval 通过才可生成 720p 发布版。镜头不通过可单独重生，不要求重做通过镜头。

数字人 + HTML PPT 模式：每页/scene 一屏一观点；标题、要点、旁白、时长、模板和数字人小窗位置独立可预览；小窗只能在合法角落并不得遮挡标题/要点。需定义 HTML 文档安全策略、字体缺失回退、动画时长、字幕安全区、导出画幅、静态预览与视频帧一致性。现有 `/api/videogen/ppt` 可作为内容 deck/plan 输入，不得把它误称为 HTML renderer。

### 3.4 音频任务详情

- 原稿、口播稿和音频分层显示；按段列出文本、状态、当前 take、播放器、试听时长及审核动作。
- 「重生本段」显式创建新的 take，并在完成后切换为候选；新音频播放核验后由用户选择接受，旧 take 保留可回滚。
- 「插入工作区」只把已批准 take 的稳定 asset 引入项目；界面需显示 project、track、clip、asset ID 及插入成功状态。重复点击须幂等，不能暗中继续用旧媒体引用。
- 长任务支持暂停/取消/恢复；失败段与已完成段账本分开。`新增` 创建新的 task/draft，不重置旧 task。

### 3.5 Task Center 与历史

每项显示 task ID、所属项目、入口/模式、状态、进度、最近事件、可恢复动作和输出资产。支持深链接到确切 task、scene/segment、take，而不只定位 workflow/tab。完成、取消、失败和排队任务都保留可审计记录；失败可重试时展示将重用哪些 checkpoints/cache、哪些会重新生成。

## 4. 状态机和数据契约

以下字段/对象是**建议新增的逻辑契约**，不是当前数据库 schema 的既有事实。实施前需对照 Prisma/SQL schema 与现 API DTO 设计迁移。

### 4.1 项目、任务、素材与版本

```text
CreativeProject
  projectId (稳定 ID)
  title, createdAt, updatedAt
  currentVersion, autosaveVersion
  assetManifest[], recoveryStatus

CreativeTask
  creativeTaskId (每次任务独立)
  projectId, workflow (video | audio | remix)
  mode (real-video | avatar-html-slides | audio | remix-analysis)
  status, inputSnapshot, settings, progress, checkpoint, error
  requestedModelPolicy, resolvedModelId
  createdAt, updatedAt, resumable

Asset
  assetId, projectId, taskId, type, contentHash, byteSize
  storageRef, mimeType, duration/dimensions, createdAt, provenance

Scene / Segment
  stable itemId, taskId, ordinal, sourceTextHash, state
  currentTakeId, approvalState, approvalNote, approvedAt

Take
  takeId, itemId, attempt, generationParamsHash, assetId
  jobId, state, cacheDisposition, createdAt, supersedesTakeId
```

完整凭据、API keys、OAuth tokens 不得进入上述对象、提示词或普通日志；reference 素材需记录来源/授权确认状态，但不要记录不必要的个人数据。

### 4.2 视频状态

```text
task: draft → queued → running → awaiting_scene_review
      → composing_480p → awaiting_full_review → upscaling_720p → done
      ↘ failed / cancelled (checkpoint retained; resumable when safe)

scene: planned → queued → generating → ready_for_review
       → approved
       ↘ rejected → regenerating → ready_for_review
```

- 批准事件以独立审核记录保存（actor、scene/take、结果、时间、备注）；不能将 `locked` 重解释为 approved。
- 某 scene 重生时新增 take；其他 approved scene 的 take 和检查点保持不变。
- 合成前校验每个当前 scene take 存在、状态 ready、approval=approved、素材 hash/参数仍匹配；不满足则禁止合成。
- 480p 成片有独立整片 review/eval 状态与报告。仅整片审核通过才允许 720p upscale。

### 4.3 音频 take 状态

```text
segment: planned → queued → generating → ready_for_review
          → approved
          ↘ rejected → regenerating → ready_for_review
```

- `currentTakeId` 与 `acceptedTakeId` 分开：用户试听不自动批准；新 take 成功不自动覆盖用户当前已接受版本。
- timeline 插入记录引用明确 `takeId` + `assetId`，而非“段落当前 URL”这种可变引用。
- HTTP 音频 URL/存储引用需保证新 take 唯一，或有可验证的版本 query/hash；不缓存覆盖同一 URL 的不同内容。
- 文本、语速、情绪、声音、引擎/模型参数均纳入稳定参数 hash；不要只用 text length 或弱 32-bit 脚本哈希作为资产身份。

## 5. 局部音频重生与“仍播放旧音频”的排查/修复

### 5.1 已知链路

当前 reviewed segment 重生请求会传 `forceRegenerate:Boolean(segment.jobId)`；服务端 `/api/tts/jobs` 保存输入并将 `forceRegenerate` 传至 TTS adapter。adapter fresh-retake 路径避开共享 cache 读写，且有单测。这降低了“adapter cache 没失效”这一单一根因的可能性，但没有验证浏览器最终播放/工作区替换的完整 E2E 链路。

### 5.2 复现诊断矩阵（改代码前先跑）

每次复现采集脱敏的 task/job/segment/take IDs、请求/响应字段、旧/新 asset hash、URL、时间戳和状态变化；不可记录文本全文、凭据或用户敏感数据。

| 检查点 | 预期证据 | 若不符的定位方向 |
|---|---|---|
| 请求创建 | `forceRegenerate=true`、新的 jobId/takeId | UI旧 jobId丢失、参数未透传、按钮误走普通生成 |
| 服务端状态 | 新 job 真正执行、segment ledger 更新、无旧 cache hit | 服务进程旧版本、重试语义错误、任务输入未保存 |
| 输出身份 | 新 job 返回新 assetId/url/hash；可解码且时长/音频内容变化 | 输出文件路径复用、上传映射引用旧结果 |
| 页面播放器 | audio element 的 `currentSrc` 指向新 take；重新加载仍一致 | localStorage key 碰撞、状态竞态、浏览器/代理缓存、React source 未更新 |
| 项目插入/替换 | clip 关联新 asset/take ID，重新打开项目仍播放新音频 | timeline 映射/替换仅改元数据，媒体 blob/file reference 未替换 |
| 新旧文本对照 | 同段改写为同索引/同长度仍得到不同 item identity | `${index}-${text.length}` key 造成状态复用 |

### 5.3 修复契约

1. 以 `segmentId`（稳定 UUID）标识片段，以 `takeId`（每次生成唯一）标识产物；输入文本或设置变化时增加 source revision，禁止用 `(index,length)` 作为持久主键。
2. 显式 API 语义建议为「创建新 take/force new」，请求需带 `creativeTaskId/projectId/segmentId/sourceRevision`；响应返回新 `takeId/jobId/assetId`。若保留现有 `/api/tts/jobs`，通过向后兼容 DTO 添加字段实现，不另造不兼容路径。
3. 每个结果是不可变 asset；cache 只能复用与完整参数 hash 相同的内容，不可让 fresh take 覆盖旧结果。记录 `cacheHit/cacheBypass` 与 hash 前缀、引擎版本，不记录敏感全文。
4. 播放器 UI 在新 take ready 后绑定其唯一 URL/asset；插入工作区引用该 take 的 asset。替换 clip 必须更新实际媒体存储引用并验证播放，不只改变显示 URL。
5. 在用户确认前保留原 accepted take；新 take 失败不影响旧音频。重复请求以明确 idempotency key 防误重复，但新的“重生”操作必须获得新的 attempt/take ID。
6. 增加单元、API 集成和浏览器 E2E 回归：同文本fresh retake不复用旧 asset；同长度不同文本不串段；连续快速重生竞态由最新明确选择控制；刷新/重开项目后播放器与 timeline 都是新接受 take；失败/取消可恢复而不丢旧版本。

## 6. API 与迁移策略

现有 API 是兼容边界，不建议一次性替换：

- 保留 `/api/videogen/plans|scripts|jobs`、`/api/videogen/ppt|live`、`/api/tts/script|jobs|synthesize`、`/api/reference/*`、`/api/render/*`。旧接口仍走规范路由，不引入 deprecated legacy endpoints。
- 对任务创建输入增加可选 `projectId`、`creativeTaskId` 与模式/参数；响应附带稳定任务身份、resume 信息与状态事件入口。旧客户端无新字段时由服务器建立可迁移的 legacy task 关联。
- 增加逐 scene 审核/当前 take 查询与审核事件能力；当前整片 `/jobs/:id/review` 继续只代表整片 review，不混用。
- TTS job/segment/take/asset建立明确关联；现有 `/api/tts/script/segments/merge`、`timeline` 能力可以复用，但关联输入必须验证 `projectId` 与 accepted `takeId`，并保持旧调用兼容。
- `/api/projects` 当前严格项目文档与 version/baseVersion 冲突处理继续生效；项目创建/恢复/自动保存都需服从 version conflict，不允许静默覆盖较新版本。
- 数据迁移按 additive-first：新增 nullable ID/关联表/索引 → 双写并验证 → 读路径切换 → 迁移旧 localStorage 状态 → 观察期后再清理旧字段。每阶段有数据库备份与可回滚发布版本。禁止在一次迁移中丢弃旧 TTS 草稿或 timeline media refs。

实现前需根据实际 DTO/schema 确认表名、唯一索引、FK、事务边界与并发锁；上面的实体名称是设计语言，不是声称仓库已有同名表。

## 7. 自动保存、恢复与资产完整性

### 7.1 统一项目身份

- 创建项目时分配稳定 `projectId`；视频/音频/复刻 task、脚本草稿、审核状态、媒体资产和时间线都引用此 ID。
- TTS workspace localStorage UUID 作为迁移期兼容键，不再是权威身份；按旧 draft 元数据提示用户将其关联到已有项目/新项目，不能静默把历史塞入共享 `default`。
- 本地快速恢复快照与 PostgreSQL 服务端版本并存时，记录来源、version、更新时间；同一项目冲突展示版本差异，按用户选择恢复/合并/放弃。

### 7.2 原子保存与媒体清单

- 将文本草稿、scene/segment/take 状态、时间线引用、审核账本、任务检查点与 asset manifest 作为可校验快照保存。
- 对媒体 Blob/文件使用独立持久 media storage；manifest 记录稳定 asset ID、hash、size、mime、duration/dimensions、storage ref、provenance。保存「插入工作区」动作应事务化：验证 asset 存在 → 项目媒体库入库 → timeline 引用更新 → 保存新版本 → 返回确认。
- 恢复时检查快照与二进制资产 hash/可读性；缺失、被移动或权限失效时明确显示「需要重新关联」和受影响 clips，不把仅恢复了 metadata 报为成功。
- IndexedDB 超额、写入失败、浏览器清理、文件句柄权限过期均要显示可操作错误；禁止静默清掉唯一资产副本。高价值项目支持显式导出包含 manifest 与媒体的 project package。
- 任务断点需保存已生成的不可变资产引用、最后完成 scene/segment、队列状态和重试策略；启动恢复前做一致性校验，避免对用户已批准的 scene 自动重生。

### 7.3 保留策略与成本

定义可配置的本地/服务端资产保留策略，默认不自动删除用户资产。至少区分：原始输入、生成 take、被接受输出、预览/代理文件、可重建缓存。删除缓存不得删除 project asset；清理过期资产前须检查引用计数/历史版本并让用户确认。对预计空间不足的长视频和多次重生任务预警；逐镜生成默认串行，避免 M6 内存/磁盘峰值。

## 8. 性能、队列、免费模型与 ComfyUI

### 8.1 全局调度

- 同一时刻 ComfyUI、FastMetal、indexTTS2 的重型阶段最多一个持有全局 GPU lock（协议见 `docs/gpu-resource-lock-protocol.md`）；由队列统一协调，不因 tab、重试或多任务请求而绕过锁。
- 队列持久化状态与 lease/heartbeat；服务重启后回收过期 worker 并从检查点恢复。取消任务停止尚未提交的后续 scene，不丢已完成结果。
- 默认串行生成 scene/segment；未来若实测证明可并行，只能由资源档位和GPU锁协议允许，且先记录内存峰值、耗时、失败率，不假设并发更快。
- 480p用于中间审片；通过后 720p upscale/发布。单场景时长、尺寸、steps 等按当前模型/模板约束验证；不要仅为用户目标 20 分钟而将单个生成片段无限拉长。

### 8.2 免费模型约束

- 服务端中央模型 resolver 对 `provider=opencode` 和 `*-free` allowlist 做硬拒绝；前端 picker 过滤仅是辅助。
- 模型目录混合返回免费/商业模型时，不允许“自动挑一个可用的”降级到付费项。provider、modelId 未知或非 free 一律失败并给出可读提示。
- 在任务记录中保留实际 resolved model ID、provider、路由策略版本；不记录 key。技能/API注入的 skills 只能追加，不能绕开必需 workflow skill 与 quality gate。
- 发版验收要扫描所有文本 LLM 调用入口（规划、脚本、复刻、TTS script、agent stream），覆盖无模型、非 free、free fallback 和模型目录变化。

### 8.3 M6 / ComfyUI 建议（本轮不安装）

1. 先启动本地栈并做只读环境 inspect；本轮 ComfyUI 不可达，不能依据静态工作流索引声称当前装好依赖。
2. 选具体目标 workflow，先 `comfy_validate_workflow`；只有缺项时生成安装计划，展示包、模型、来源、磁盘/重启影响并取得用户确认，再通过白名单安装流程执行。
3. 安装后重新 inspect/validate，跑低分辨率单样验证输出和 GPU lock；记录节点/模型版本、M6设备档位、耗时、内存和输出质量。
4. 先支持已验证的 `storyboard-first-frame`。角色一致性/upscale-detail 仅在依赖存在且校验通过后启用；否则 UI 标为不可用并提供解释，不静默降级成幻灯片。
5. 长音频继续用 IndexTTS2 HTTP + NestJS job ledger；不为了统一 UI 强行迁移到当前 unavailable 的 ComfyUI TTS 节点。
6. 以动态能力探测和 health status 驱动入口提示；更新 `docs/local-stack.md` 与工作流索引中的过期矛盾时，写明验证日期/硬件/版本。

## 9. HTML PPT 与视频制作契约

数字人 + HTML PPT 模式需要明确两个资产层：

1. **内容 deck**：一屏一观点的 title/bullets/narration/duration、页序、来源与审核状态；可复用现有 `/api/videogen/ppt` 的 deck/plan 生成作为候选输入。
2. **渲染 slide**：经过模板/布局系统形成可预览、可固定尺寸输出的 HTML/CSS/图层资产；其安全边界、字体、资源引用、动画和导出组件需要单独技术 spike。不能让不受信任 HTML 任意访问本机文件、网络、密钥或跨源内容。

预览与视频导出需使用同一份版本化 slide spec；每页导出时校验画幅、安全区、字体 fallback、文字溢出、数字人小窗位置与页时长。无可靠 HTML-to-frame 环境时明确阻断该模式或提示降级，不伪装为已导出动态视频。合成片按 scene checkpoint 生成，支持单页重新渲染而保留已通过页面。使用 AI 生成的示意图/重建界面不伪装成真实客户界面或数据。

## 10. 发布、安全与质量门禁

- 发布前必须有真实的成片 job/asset、480p/720p审核与 `eval/look` 证据、版权/肖像/声音授权检查；审核不通过不得发。
- 用户确认信息至少包括平台、账号/connector、具体成片版本、标题/描述/标签、隐私级别；默认不公开。确认应绑定将发布的 asset hash/version，成片换版后旧确认失效。
- 发布后持久化 `recordId`、connector、状态、平台 URL/ID（若平台返回）、人工确认要求及时间；只在状态为 `published` 且有平台证据时称成功。
- B 站若进入 `awaiting_manual_confirm`，显示等待用户在平台完成确认，不自动绕过；失败重试需要再次确认。
- 生成/审核/发布审计日志可追踪 task/take/asset/version 与模型路由，不包含原始密钥、Cookie、敏感全文。控制日志访问与保留期。
- 参考视频只处理用户有权提交的素材；对第三方内容分析不直接复制受保护素材或声音/肖像。音乐只使用明确授权素材。

## 11. 分阶段实施与回滚

### 阶段 0：现存改动审阅与基线

- 由代码负责人先审阅现有 18 个脏文件改动，划清已实现、未实现与计划范围；建立干净基线/提交点，不由本方案作者清理或重置用户工作树。
- 复核现有 schema、API DTO、当前 job/task/history UI，采集 TTS 旧问题最小复现日志；运行只读健康与 `node scripts/sync-agent-skills.mjs --check`。
- 定义 4000 字默认范围、HTML slide MVP、人工逐镜审核和发布确认产品决策。
- 回滚：此阶段不改运行数据和代码；发现工作树来源不明时暂停后续实施。

### 阶段 1：任务/项目身份与音频 fresh take（先修可靠性）

- 新增稳定 `creativeTaskId/projectId/segmentId/takeId/assetId` 关联和审核账本；保留旧接口与 localStorage 迁移兼容。
- 修复 TTS 新 take 的状态、播放器、timeline media reference 闭环；先交付诊断矩阵所列单元/API/E2E测试。
- 持久化取消/恢复、错误与 checkpoint；用有限样例测 IndexedDB/服务端恢复。
- 回滚：关闭新 UI/写入 feature flag，旧 API/job 继续读；迁移字段先保持 nullable，不删除旧状态/资产。

### 阶段 2：视频逐镜审核与480p→720p闸门

- 增加 scene take 与审核事件；禁止将 `locked` 推断为 approved。
- 先实现单镜预览/批准/退回/重生及断点恢复，再接入「全部批准 → 480p → 整片 review/eval → 720p」闸门。
- 回滚：关闭逐镜审核新入口，继续使用旧 video job；新增记录保留以便重新启用，不删除 `clips.json`/资产。

### 阶段 3：三入口 IA、Task Center 与自动保存

- 合并 UI 入口，保留原 workflow deep link 的兼容重定向；统一任务历史和恢复。
- project/task/asset manifest 与 timeline 插入事务接通；校验媒体可恢复后再宣称自动保存闭环。
- 回滚：通过 feature flag 恢复旧 tab 导航；历史 task/deep link 路由保持有效。

### 阶段 4：HTML PPT 数字人模式

- 先做不调用 GPU 的 renderer/导出技术 spike（真实测预览、字体、尺寸、导出一致性和本地安全）；达标后再接 deck、数字人图层与逐页审核。
- 未满足确定性导出/安全要求前保持模式预览或禁用，不切到假视频/静态幻灯片降级。
- 回滚：隐藏该模式入口，不影响真实视频、音频和既有 PPT API。

### 阶段 5：性能与发布闭环

- 以 M6 实测建立质量/耗时/磁盘基线；按需验证 Comfy workflow 与安装计划，需安装/下载时另行征求用户确认。
- 发布流程接入质量门禁、明确授权、状态轮询和人工确认；先草稿/私有试验，再由用户指定公开发布。
- 回滚：禁用自动化提交，保留可审计草稿和已有平台记录，不自动重试。

## 12. 验收矩阵

| 范围 | 通过条件 | 验证证据 |
|---|---|---|
| 三入口导航 | 首页只有视频/音频/复刻三个核心入口；旧深链能定位对应入口和具体 task；切 tab 不清除运行任务 | 浏览器 E2E：四旧入口路径映射、任务恢复、刷新/前进后退 |
| 默认字数/时长 | 新任务默认为约 4000 字；旧 task 保持保存时的字数/时长；用户可见估算非时长承诺 | 创建请求/持久化 settings 与 UI 显示对照；口播实测计时 |
| 逐镜审核 | 每 scene 有独立 take 与审核记录；未批准任一镜头时合成被拒；单镜重生不改变其他已批准 take | API 集成 + E2E；数据库事件/资产 ID；合成前置校验 |
| 480p/720p | 先形成 480p 审片版；review/eval 通过才允许 upscale；720p ffprobe 尺寸/编码正确 | job 状态、review/eval JSON、`ffprobe`、真实输出播放检查 |
| TTS fresh take | 每次重生返回新 take/asset；旧 accepted take 仍可用；网页试听与插入时间线都关联新 take；刷新和恢复后一致 | TTS 单元测试、API 请求/响应、network audio hash、browser E2E、project reopen |
| 任务中断恢复 | 重启后 job 从正确 checkpoint 恢复；完成项不重复生成；取消时保留已完成 take | 模拟重启/取消/恢复集成测试与 task event ledger |
| 自动保存与媒体恢复 | 项目 snapshot 与媒体 manifest 对应；重开项目能验证实际 Blob/hash；缺失资产给出明确 relink UI | 浏览器存储清理/权限撤销测试；导出/导入项目包；快照版本冲突测试 |
| HTML slides | 每页一观点；预览/导出同 spec、无溢出、符合安全区；数字人小窗不遮挡要点；失败不静默降级 | 固定测试 deck 的逐页图像对比、画幅/字体/文字溢出检查和视频 `ffprobe` |
| 免费模型 | 任意入口都拒绝非 `opencode` 或非 `*-free`；目录混合不导致付费 fallback；日志记录实际免费 model ID | resolver/API 测试：free/paid/unknown/empty/fallback 四类；运行时脱敏日志 |
| GPU 资源 | ComfyUI/FastMetal/indexTTS2 重型阶段绝不并发占用锁；崩溃 lease 可恢复，用户可取消 | 锁协议测试、并发压力/崩溃恢复测试、GPU lock 日志 |
| 发布 | 未授权不能提交；确认绑定具体资产版本；发布状态和手动确认如实显示 | connector mock/API integration；真实平台发布只在用户单独确认后执行 |

执行测试时使用仓库实际配置的 test runner 与 script；本方案未执行测试，也不在此假定脚本名称。对所有命令和输出保存退出码/版本/环境，避免把静态审查描述为实测通过。项目技能同步可用 `node scripts/sync-agent-skills.mjs --check`；M6 视频流水线诊断可在服务稳定后由授权人员执行 `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict`。

## 13. 风险、开放问题与实施门禁

### 高风险

- PostgreSQL schema/API/历史 task 迁移会影响正在运行任务和用户资产；采取 additive-first、备份、双读/双写验证与功能开关。
- 资产只改元数据但没替换二进制，可能造成“UI显示新音频、实际播放旧文件”；以 asset hash 和真实播放 E2E 做 DoD。
- scene 审核、成片审核和发布授权是三种不同批准，不能用一个布尔值合并。
- GPU 锁被绕过会引发内存竞争、任务失败或设备不可用；所有入口共用队列/锁。
- 用户对自动发布的要求须受逐次发布确认、隐私设置和平台手工确认约束。

### 需产品/技术负责人确定

1. 4000 字是所有新音频/视频口播稿默认，还是仅长片；创建时字数范围与约 20 分钟估算的可编辑程度。
2. 逐镜审核是否只支持单镜批准，或支持用户显式批量批准（默认逐镜）；拒绝理由是否必填。
3. HTML PPT 第一阶段接受的模板范围、数字人素材来源、是否必须本地导出、浏览器/字体最低要求。
4. 项目本地媒体与服务端资产的权威副本、备份周期、存储配额与用户删除策略。
5. B 站/YouTube connector、账号选择与隐私默认；是否允许用户选择“经逐次授权后自动提交”，不得解释为无确认自动发布。
6. M6 上各 Comfy 模板、数字人口型链、模型磁盘占用和实际性能需重新 inspect/validate/benchmark；本次健康或旧文档不足以作上线保证。

## 14. 本次审查结论

- **建议方向**：将用户体验聚合为三入口，但以稳定 project/task/take/asset 身份、可恢复的逐项审核、GPU 串行队列、严格免费模型 allowlist 和发布确认作为先行架构约束。
- **TTS 问题结论**：现有 adapter fresh-retake 路径已有绕缓存保护；“仍播放旧音频”的确切根因未复现。优先查完整请求/输出/播放器/timeline asset 链和 localStorage 段 key 碰撞，不先武断重写缓存层。
- **M6/ComfyUI 结论**：静态索引存在若干可用/有条件可用模板，但本次 ComfyUI endpoint 不可达；没有安装或下载。需在实施时按目标 workflow 逐项实时 inspect/validate。
- **交付状态**：本文件为静态审查与实施方案，不代表功能已经改造、测试通过、媒体生成成功或已发布。实施需分阶段确认、测试和验收。

## 15. 当前工作树实施状态（增补）

本节只记录当前工作树中有代码/测试证据的切片，不代表整体方案完成、生产验收或真实媒体/平台运行通过。未提交改动包含此前工作，不能把整份 diff 归因于本轮；未做数据库破坏性迁移、模型安装/下载、真实媒体生成或第三方发布。

### 已验证的代码级切片

- **入口与口播默认值**：AI Studio 三入口及视频内部模式调整、约 4000 字目标与 HTML PPT 未实现说明已有定向 UI 测试/typecheck 证据。
- **TTS 身份、审核与项目存储**：fresh take/segment/revision、服务端 per-take review JSON、timeline placement metadata、项目 `aiStudio.tts` pointer/manifest、autosave恢复时本地 Blob/size/可用 SHA-256 只读核对及缺失 relink 提示均有定向测试。未复现用户报告的旧音频问题，也未实测真实浏览器/IndexedDB项目关闭重开和时间线播放。
- **项目与任务定位**：reference及publish记录的窄工作流切片写入/筛选活动 `projectId`；Task Center能定位当前项目video/TTS真实job ID，并将TTS job input里安全的segment/revision/take身份用于定位当前审核段。只在段与可选revision精确匹配时高亮；take历史不存在时明示不匹配，未实现完整历史take恢复。全工作流projectId统一、稳定`creativeTaskId`、视频scene深链及版本冲突恢复仍未实现/验收。
- **逐镜审核与720p服务门禁**：scene approval事件绑定clip fingerprint；未批准时不合成；单镜改动归档旧take且不改其它已批准镜；720p服务检查done、整片review approved、eval passed与480p源后才调用转码。以上是stub/fake下的服务/UI测试，未形成真实480p审片、真实 eval、ffprobe结果或720p可播放发布版证据；取消/服务重启恢复尚未完成。
- **HTML PPT prototype**：新增版本化slide spec和确定性静态HTML prototype，有输入边界/转义/无外链与单测；没有浏览器像素级溢出/遮挡验收或视频帧导出。
- **免费模型与GPU锁**：服务端文本LLM入口代码限制到官方OpenCode host和free model，定向测试通过；ComfyUI MCP源码入口强制锁且Server heartbeat写入短暂失败后重试，代码与单测通过。当前会话运行工具schema仍暴露旧`acquireGpuLock`参数，且ComfyUI endpoint不可达；没有host reload权限。Render queue另有DB claim/lease代码切片（下项），但未验证真实DB迁移或真实多进程压力；ComfyUI/FastMetal/indexTTS2全链路仍未验收。
- **Render队列claim/lease补充**：增加仅追加的`render_jobs.lease_owner/lease_expires_at`字段和索引；worker以数据库条件更新原子claim，owner约束心跳/进度/终态，定时扫描可恢复无lease或过期lease的任务，优雅关闭等待执行器中止后释放为queued，取消清除租约。Server service/queue 9项测试通过，typecheck通过。未将此代码级证据外推到ComfyUI/FastMetal/indexTTS2 GPU互斥，也未在真实数据库、多进程压力或host运行态执行schema与队列验收。
- **发布门禁**：无显式确认只stage；videogen发布需approved+eval passed+720p rendition，切片需父job quality gate；确认时保存/恢复项目ID、账号标签与完整元数据，failed重试有二次确认，Wizard有版权/质量用户确认。Fake adapter与服务/组件测试通过；没有真实connector、账号、外部状态同步或真实发布验证。
- **迁移/回滚设计与版本写入**：`docs/ai-studio-data-migration.md` 完成 additive-first、旧新格式兼容、双写边界、备份恢复、建议 feature flag、409恢复和无破坏性回滚设计。`ProjectsService`现将create/update/restoreVersion的project与version snapshot写入置于单事务；update在project row lock内检查`baseVersion`，同版本双writer fake-transaction竞争测试仅一个成功。`projects.service.test.ts` 8项通过、Server typecheck通过；未做真实PostgreSQL并发/rollback测试。没有新增实际flag/schema migration、备份恢复或生产演练。

### 代表性定向证据

- 服务端免费模型：4个测试文件、42项通过；Web任务定位：7个测试文件、52项通过；两端相关typecheck通过。
- TTS ledger/autosave：Web 4个测试文件、131项通过/4项skip；Core项目文档校验9项、Server镜像同步1项通过；Web/Server/Core typecheck通过。
- 逐镜审核：Server videogen 16项、Web store/审核UI 11项通过；720p gate Server 5项通过；Server/Web typecheck通过。
- ComfyUI MCP强制锁5项、Server GPU lock 6项通过；MCP/Server typecheck通过。
- 发布：Server publish service 13项，Web wizard/记录/card/store 4个文件20项通过；Server/Web typecheck通过。
- 任务定位增补：Server TTS target与render lease共3文件、11项通过；Web AIStudioPanel/TTS审核target/面板mode共3文件、39项通过；Server/Web typecheck通过。Target仅定位当前项目job和存在精确segment/revision的当前审核段。
- 全workspace回归：本轮根目录`pnpm test`（`pnpm -r test:run`）退出码0；Server 80文件491通过/1跳过、Web 238文件1338通过/7跳过、Core 211文件1541通过/20跳过；其余有测试脚本的workspace也通过。根目录`pnpm typecheck`在14/15 workspace projects全部通过。

以上均为定向测试，不是AI Studio目标浏览器E2E。尝试根目录 `pnpm test:e2e` 失败于缺少 Playwright Chromium executable；未安装浏览器。该脚本只覆盖 `apps/studio/e2e/effect.spec.ts`，与本改造无关。最终验收仍需：在获准环境中验证实际ComfyUI运行注册/工作流、真实TTS旧音频与项目重开播放、真实渲染/eval/ffprobe/upscale、视频生成和TTS取消/重启及其跨进程lease、平台连接器确认/状态链，并补全所有剩余TODO。Render队列的claim/lease目前仅有代码测试证据。当前结论是**分片实现且部分代码门禁通过，整体方案未完成**。
