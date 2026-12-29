# AI Studio 数据迁移、兼容与回滚设计

> 状态：设计完成；尚未实施数据库迁移、功能开关、批量回填或生产回滚演练。
> 范围：AI Studio 项目内任务/TTS take/asset 元数据演进；不批准删除旧字段、清理历史资产或修改生产数据。

## 1. 设计目标与不变量

本设计用于后续逐步引入稳定任务身份、项目级 TTS ledger 与更完整的任务恢复，同时不让新旧客户端互相覆盖数据。

必须保持：

1. **先加后删**：首轮只增加可空字段/表或可选 JSON 子树；不重命名、不删除、不重解释旧字段。
2. **旧数据可读**：缺少新身份或 ledger 的项目仍可打开；历史 task、timeline clip 与媒体引用不因迁移失败而丢失。
3. **单一权威写入**：每个实体明确唯一 authoritative store。客户端缓存/localStorage 不是服务端 project snapshot 的第二个权威副本。
4. **更新可追踪**：项目写入必须基于明确版本；冲突不能静默 last-write-wins。
5. **回滚不靠降级破坏数据**：代码回滚后保留新字段/记录；旧代码忽略新字段时不得使用户数据不可逆丢失。
6. **不自动清资产**：迁移和回滚都不删除音频、视频、上传文件、take 或 project version。

## 2. 当前实现基线（静态代码审查）

以下是当前工作树代码事实，不代表已通过生产数据库或浏览器运行验收：

| 区域 | 当前事实 | 对迁移设计的影响 |
|---|---|---|
| Project document | `packages/core/src/storage/project-document.ts` 当前版本为 `1.2.0`；旧版本迁移按序补齐字段，迁移注释约定保留未知字段；validator 对 `project.aiStudio.version` 与 `aiStudio.tts.version` 要求 `1` | 新 project JSON 字段优先作为可选、追加字段；升级版本前需补旧/新文档兼容测试，不能把读取时的内存规范化误当成持久化回填 |
| TTS ledger | `Project.aiStudio.tts` 可选，包含版本 1 的 `segments/takes/assets`；项目 ledger 分离 `currentTakeId` 与 `acceptedTakeId` | 新客户端可读无 ledger 的项目；pending take 不得覆盖 accepted pointer；任何 manifest 更新都要保留旧资产引用 |
| Project API | `projects` 保存 JSON data；`project_versions` 保存带 title/data 的快照，最多保留 200 版；`PUT /projects/:id` 接收可选 `baseVersion`，过期版本返回 409 与 changed-path 摘要 | 409 必须进入显式刷新/合并/重试流程；不能静默重发覆盖 |
| 并发写入 | `ProjectsService` 现已将 create/update/restoreVersion 的 project snapshot 与 version snapshot 写入放进同一事务；update/restore 先锁 project row，`baseVersion` 检查在锁内完成 | 新增的竞争测试使用串行 fake transaction；尚未在真实 PostgreSQL 做并发/回滚集成验收，不能宣称生产并发已验证 |
| Schema 启动 | `database.module.ts` 主要用幂等 `CREATE TABLE IF NOT EXISTS`，部分新增字段用 `ADD COLUMN IF NOT EXISTS` | 这不等于备份、迁移历史、锁定、回滚或部署编排已经具备；每个新 DDL 仍需单独审阅与兼容测试 |
| Feature flags | 当前前端源码未发现 AI Studio 迁移专用 flag | 下述 flag 是待实现的控制面设计，不得描述为已有配置 |

## 3. 目标数据归属

| 数据 | 首选权威存储 | 兼容/派生副本 | 注意事项 |
|---|---|---|---|
| Project timeline、media library、AI Studio 项目指针/manifest | project snapshot（服务端 `projects.data`；本地项目按其既有保存机制） | 浏览器缓存只做恢复辅助 | project JSON 整体写入需用 `baseVersion`；应用层只更新目标 subtree，避免丢弃 timeline/media |
| TTS job 执行状态与 checkpoint | 服务端 job registry / TTS job ledger | Task Center 投影 | 不能从 UI cache 推断任务完成；跨 worker claim/lease 属于单独实现项 |
| Segment/revision/take 关系及审核状态 | project `aiStudio.tts`，并保留现有服务端审核记录 | localStorage 旧 session 仅作为兼容导入源 | `segmentId + sourceRevision + takeId` 必须稳定区分；旧 session 补身份时不得重写已有 job/take |
| 音频二进制 | 实际上传/本地 Blob 所在存储 | project manifest 记录引用、hash/size 等元信息 | 元数据迁移不等于媒体存在；不能只改 URL/metadata 就声称旧音频修复 |
| `creativeTaskId` | 未来跨工作流 task identity registry（待设计/实现） | 域内 job ID 是兼容定位符 | 当前 `generation_jobs.id`、render job id、TTS segment job id 不自动等于稳定跨工作流 ID |

## 4. 分阶段 rollout

### Phase 0 — 基线与恢复准备（执行任何写入前）

- 记录 schema 版本、项目文档版本、活跃任务/项目规模及现存旧形状；只读扫描不得输出敏感内容。
- 由有权限的运维人员对数据库和关联媒体存储分别做可恢复备份，记录时间、范围、加密/访问控制、保留期及校验和。
- 在隔离环境实际恢复备份，检查项目、版本快照和媒体引用；不能只凭“备份命令成功”作为恢复证明。
- 固定老客户端/老项目 JSON fixture，覆盖无 `aiStudio`、有 TTS session 但无 ledger、partial manifest、未知字段及 stale `baseVersion`。
- 任一备份无法恢复、写入来源不清或 schema 不兼容时停止 rollout。

### Phase 1 — 兼容读路径（只读新结构）

- 新 reader 按字段存在性解析：有合法 `aiStudio.tts` 时读取 ledger；没有时维持旧 session/task 读取并在内存构造兼容视图。
- 对非法或未知新版本保留原始 project data，并返回明确的兼容错误/只读提示；不得把未知版本强行降级并保存。
- 兼容视图不得在打开项目时自动持久化。用户未触发保存前，不回填身份、不改变 pointer、不清理旧记录。
- 为旧/新 shape 建立 round-trip 测试：加载后不操作再保存，不应丢失未识别字段；涉及旧客户端保存时须有服务端保留 opaque subtree 或明确拒绝不兼容写入的测试。

### Phase 2 — Additive schema/API 与原子版本写入

- 只有当 relational 索引/查询确有需要时再新增 nullable 字段/表；优先沿用 project JSON optional subtree，避免重复存储同一权威关系。
- 新字段必须有默认兼容语义、幂等 DDL、数据约束和回滚说明；不对历史行强制填造无法证明的 ID。
- 在开放新双写/多 writer 前，先将 `baseVersion` 比较、project snapshot 更新、version snapshot 写入纳入一个 DB transaction 或等价的条件更新；并发冲突只能有一个成功，其余返回 409。
- `restoreVersion` 与其他完整 project snapshot 写入口也需采用同一并发/版本策略，避免绕开 CAS。
- Migration DDL 与应用双读/双写分开发布；先部署可读新旧格式的代码，再增加 schema。数据库恢复不能依赖应用回滚脚本。

**当前代码切片**：上述事务边界已在 `apps/server/src/projects/projects.service.ts` 落地：project row `FOR UPDATE`、版本检查、project write 与 version snapshot/prune 位于同一 transaction；create/restoreVersion 也把 project/version 写入放在同一 transaction。`projects.service.test.ts` 的同一 `baseVersion` 双 writer 测试由串行 fake transaction 验证仅一个成功、另一个 409。此测试不替代 PostgreSQL 并发、锁等待、事务 rollback 或部署级验证；其余 DDL/flags/backfill/备份仍未实施。

### Phase 3 — 有限双写与 shadow validation

- 仅在明确的兼容窗口内双写；目标是新权威 project ledger 与旧消费者所需的兼容投影，不能把 localStorage 和 project snapshot 两边都当权威。
- project JSON 的 pointer/manifest 应在一次 project snapshot 保存中原子落盘；外部媒体上传先成功再写引用，失败时保留旧 accepted pointer，并记录可重试的孤儿上传，不得丢旧音频。
- 对每次写入做只读一致性比较：segment/revision/take、accepted/current pointer、job ID、asset ID、hash/size。差异进入脱敏审计/指标，不自动修复或删除。
- 双写失败必须显式返回可恢复错误；禁止只成功写一边却向用户显示“已保存/已接受”。
- 观察期覆盖旧客户端读写、刷新、服务重启、409、上传失败及重复请求；没有真实兼容性证据，不扩大流量。

### Phase 4 — Lazy backfill 与 feature rollout

- Backfill 默认采用用户项目被显式打开并通过校验后的幂等 lazy migration；先 dry-run 统计受影响记录与无法映射项，不对无证据的旧 job 猜测 project/segment/take 关系。
- 每次 backfill 使用原 project version 作为前置条件；版本变化则停止并走 409，不重放过期 snapshot。
- 分别控制新 UI、ledger read、ledger write/backfill。开关必须有明确默认关闭状态、服务端拒绝/降级语义、观测指标和操作者权限；前端隐藏入口不是后端安全边界。
- 推荐推进顺序：内部测试项目 → 有备份/恢复证据的小范围项目 → 扩大范围。每步都要求错误率、409、双写差异、资产完整性和恢复验证在预设阈值内；阈值由负责人上线前批准，本设计不虚构数值。
- 任何阶段出现资产 hash/引用不一致、旧 accepted pointer 被覆盖、项目字段丢失或无法恢复的 409，立即停止扩大并关闭新写入。

### Phase 5 — 兼容窗口后的收敛（不包含在本轮授权）

- 只有确认旧客户端退出、导出/导入与项目版本恢复均兼容后，才可另行提案停止旧格式写入。
- 删除旧字段、旧 localStorage 数据、历史 job、过期资产或 DB columns 必须单独评估、备份、获得授权并提供可验证恢复方案；本设计不批准任何 destructive cleanup。

## 5. 建议的开关语义（尚未实现）

| 开关能力 | 关闭时 | 开启时 | 失败处理 |
|---|---|---|---|
| 新 UI/Task Center 深链 | 保持旧入口与域内 job 路由 | 展示已通过兼容验证的新入口/深链 | 可关闭 UI，不改写历史任务 |
| Project ledger read | 旧 reader/兼容视图 | 优先读合法的 project ledger；缺少时 fallback 旧格式 | 未知版本/损坏数据进入只读错误，不覆盖源数据 |
| Project ledger write/backfill | 不写新 subtree、不自动补历史 | 仅对当前通过 `baseVersion` 校验的项目写入/懒回填 | 事务失败整次不宣称成功；保留旧 accepted pointer |
| 双写一致性检查 | 不做 shadow compare | 记录脱敏差异并告警 | 只告警/暂停 rollout，不自动修复或删数据 |

开关实现前需明确配置来源、权限、审计、启动默认值和跨版本兼容；不应让前端单独决定是否接受不安全写入。

## 6. 409 冲突与客户端恢复契约

1. 收到 `version_conflict` 后保留本地未提交编辑和原始 `baseVersion`，不自动重试完整 JSON。
2. 拉取最新 project snapshot/version 与 changed paths；将本地 patch 与服务器新版本做字段级比较。
3. 仅对双方修改路径不相交且语义安全的字段允许用户确认后的 rebase；同一 TTS segment pointer、timeline/mediaLibrary 或 task state 同时变更时必须人工选择。
4. 用户选择保留服务器版本时先将本地变更放入恢复草稿/导出；不能直接丢弃。
5. 用户确认合并后以最新 `baseVersion` 再提交；再次 409 则重新进入流程，不循环自动重试。
6. 缺失 Blob、hash 不匹配或文件权限过期属于媒体恢复问题，不能以 project JSON 保存成功代替音频/视频可播放验收。

当前 API 已返回 409 和 changed-path 摘要；上述自动/交互式 rebase、draft preservation 与跨 store 原子更新仍属于待实现工作。

## 7. 回滚步骤与禁止事项

回滚触发条件包括：项目写入错误显著增加、双写差异、旧 accepted take 被覆盖、project snapshot/asset manifest 不一致、旧客户端无法读写或备份恢复失败。

1. 暂停 rollout，关闭 ledger write/backfill 与新 UI 入口；保留只读诊断能力。
2. 停止新迁移/回填 worker，等待已开始的事务结束；导出失败 task、冲突计数和脱敏差异。
3. 保留新 schema、字段、project snapshots、历史 takes 和媒体文件；**不执行 down migration、不 DROP、不删数据**。
4. 若应用需回滚，部署已验证能忽略/保留新字段的兼容版本；否则先保持服务只读或停写，不用旧客户端覆盖整份 project JSON。
5. 从最近的可恢复备份恢复必须在隔离环境验证，并由数据负责人批准恢复范围与时间点；不得将尚未验证的 restore 命令作为生产操作步骤直接执行。
6. 修复后先在隔离环境重放兼容 fixtures、409 并发测试与资产完整性检查，再由负责人批准重新 rollout。

保留原 project version snapshot 与 append-only 新字段是首选回滚方式；回滚应用版本不等于恢复媒体二进制，也不保证撤销已提交的外部平台发布。

## 8. 实施前门禁与验收证据

上线前至少补齐：

- project document 旧/新版本 round-trip、未知字段保留、损坏/未知版本只读处理测试；
- migration 幂等性、空库与既有库升级、schema introspection、并发部署与失败重试测试；
- 原子 `baseVersion` CAS/transaction 并发测试（两 writer 仅一个成功，另一个 409）；
- 双写部分失败、重复请求、上传失败、accepted pointer 不变及恢复重试测试；
- 旧客户端保存不擦除新 subtree 的集成测试；不兼容客户端有明确拒绝/升级提示；
- lazy backfill dry-run 与幂等测试，无法映射项目不产生伪 ID；
- 备份恢复到隔离 DB 与媒体存储的实际演练记录；
- 浏览器项目关闭/重开、IndexedDB 缺失 Blob、hash mismatch、权限过期与 409 UI E2E；
- 观测、告警、开关权限与回滚演练记录。

只有代码、测试和目标环境证据都满足后，才可将“设计完成”推进为“已实施”或“已验收”。本文件本身只完成设计，不代表上述任一执行门禁通过。
