# 未完成任务总清单

> 状态：已标注已完成项；TODO-01 已完成，TODO-02/05/06 部分完成，TODO-09 文档化完成。未勾选项仍未完成或待验收。
> 来源：`docs/TODO-quality-consistency-optimization.md`、当前实现/测试核对及本地 lipsync/PIP 实测记录。
> 规则：模型/依赖下载、需要用户资产或人工目检的项目单独标注；不因代码存在就标成实测完成。

## 执行顺序

### TODO-01 — PIP 合成回归测试
- **状态：已完成**
- **范围：** 对 `videogen-compose` 的 `pipOverlay`/`pipPosition` 渲染路径增加真实 FFmpeg 集成测试，验证带静态图小窗时产物可解码、时长合理；不触发生成模型或下载。
- **完成标记：** [x] FFmpeg 集成回归与 PIP 画面/时长验证。
- **验收：** 已新增 `apps/server/src/render/executors.test.ts` FFmpeg 集成测试，以角落像素验证 PIP 实际叠加并核对输出时长；渲染测试文件 9/9 通过，server TypeScript 检查通过。

### TODO-02 — P2-3 扩展为完整镜头角色分轨
- **状态：部分完成（A/B-roll/PIP 顺序时间线与 PIP 时间窗已覆盖；独立 B-roll 插入/多轨路由仍待实现）**
- **范围：** 设计并实现基于 `shotRole` 的 A-roll 主画面、B-roll 镜头替换/插入、PIP 叠加及音频路由/时间窗；当前只有 shotRole 透传和独立 PIP overlay 最小路径。
- **已实现：** render segment 接受 `shotRole`；有角色标记时只在 `pip` 镜头时间窗叠加 presenter 图，A-roll/B-roll 区间不叠；没有角色标记的旧任务保留原兼容行为。
- **已完成：**
  - [x] `shotRole` 传递及 PIP 按镜头时间窗叠加。
  - [x] A-roll→B-roll→PIP 三段 FFmpeg 集成回归：仅 PIP 段出现小窗，输出时长约 3 秒。
- **未完成：**
  - [ ] 独立 B-roll 媒体替换/插入、完整 plan→render 契约及多轨音频路由。
- **验收：** render segment 接受 `shotRole`；集成样片覆盖 A-roll、B-roll、PIP 三段顺序，验证前两段无 PIP、仅 PIP 段出现角落图，并核对总时长。完整 plan→render 类型契约、独立 B-roll 插入、多轨音频路由及更广泛时长/帧率验收仍未完成。
- **限制：** 需要确定生成的 PIP/镜头媒体与时间窗映射；未经测试不可宣称生产可用。

### TODO-03 — P2-2 口型/身份量化质检
- **状态：部分完成**
- **已完成：**
  - [x] ffmpeg 嘴部帧差 `mouthMotionScore` 代理（不是 SyncNet 量化结果）。
  - [x] MediaPipe 探针脚本已加入仓库；当前环境缺模型且 MediaPipe 1.5.0 无旧版 `solutions` API，未完成实际量化。
- **待办：** MediaPipe 1.5.0 当前没有旧版 `solutions` API，脚本未绑定本地 FaceLandmarker 模型；需确认并通过白名单取得模型后实现唇部开合与音频包络偏移。SyncNet/InsightFace 不在本项默认安装范围。
- **验收：** 明确记录版本/模型来源；构造静止嘴部与偏移音频负例；输出指标、阈值及降级状态；不把代理指标表述成 SyncNet。
- **阻塞：** 模型文件下载需用户确认/白名单，不自动下载。

### TODO-04 — P2-1 口型自然度人工验收
- **状态：待人工目检**
- **素材：** `/tmp/musetalk_sample30s.mp4`、`/tmp/e2e_indextts2_lipsync_pixabay_bgm.mp4`。
- **当前证据：** 真实 indexTTS2→MuseTalk→Pixabay BGM 机械链路通过；短片 mouthMotionScore 约 0.065，低运动告警；MuseTalk 当前使用 bbox fallback。
- **验收：** 人工检查口型同步、脸部稳定、无明显崩坏/黑帧/冻帧；记下逐项通过/失败和样片路径。

### TODO-05 — P1-5 参考拆解视觉标签与节奏指标
- **状态：部分完成（联系表/本地转写可见；多模态标签与音频指标未做）**
- **已完成：**
  - [x] 联系表路径及带时间戳 ASR 分段在 ReferenceLibraryPanel 显示（最多 40 条）；资源路径限制在 `/uploads/reference/`。
- **未完成：** 多模态逐拍画面标签，以及语速、停顿、响度/BGM 结构化指标。
- **待办：** 将联系表交多模态审核并保存逐拍景别/主体/运镜/字幕位置标签；补语速、停顿、响度/BGM 指标的结构化结果及展示。
- **验收：** 本地视频分析能持久化逐拍标签和指标；UI 能查看并与原拍/复刻镜对齐；测试覆盖无音轨/无关键帧降级。

### TODO-06 — P1-5 逐拍编辑/锁定 UI
- **状态：部分完成（逐拍编辑/本机持久化/锁定保留已实现；自动化组件测试待补）**
- **已完成：**
  - [x] 参考拍↔复刻镜对照表；逐拍时长、旁白、画面描述编辑。
  - [x] 锁定状态进入计划并存入浏览器 localStorage；重生成时按镜头 index 保留锁定镜头；已有计划可直接提交成片任务。
- **待办：** 补组件交互测试；锁定镜头按 index 合并无法覆盖删拍/插拍后的语义对应，需更稳定 beat id 才能支持复杂重排。
- **验收：** web TypeScript 检查通过；UI 操作可编辑并提交当前回显计划。组件测试尚未实现，不标记完整完成。

### TODO-07 — P1-3/P1-4 TTS 实机标定
- **状态：待实机样本**
- **待办：** 用授权同/异音色样本标定 speaker threshold；补 F0 统计和专有名词/中英混排错读回归；定位 indexTTS2 长文本/冷启动耗时。
- **验收：** 记录样本来源、环境、阈值口径、耗时和失败用例；不虚构阈值或质量结果。
- **阻塞：** 缺可用于 A/B 的参考音频/目标文本样本。

### TODO-08 — P0-5 音色资产与 IPAdapter 兼容核验
- **状态：待核验/待命名确认**
- **待办：** 明确 `services/indextts2/voices/` 资产与 `INDEXTTS2_VOICE_MAP` 的目标命名；实测 `t2i-ref-ipadapter.json` 与当前 checkpoint/模型组合。
- **验收：** 映射文件与实际资产一致；参考图生成成功并记录 checkpoint、节点、模型和日志。
- **阻塞：** 命名偏好/资产授权与本地 ComfyUI 模型状态需确认。

### TODO-09 — MuseTalk 补丁与部署状态沉淀
- **状态：文档化已完成（本机外部补丁，不等于可复现部署）**
- **范围：** 为 `/Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk` 外部补丁整理版本/改动摘要、备份恢复步骤，并在项目文档中区分仓库代码和机器本地依赖。
- **证据：** `docs/musetalk-local-patch.md` 记录本机目录、修改文件、现有备份、依赖/模型与验证结果，以及检查差异和恢复前先存档的操作流程。补丁本身未纳入仓库，不能视为可复现安装。
- **完成标记：** [x] 本机补丁状态与恢复注意事项已文档化。

## 本轮进度记录

| 日期 | TODO | 结果/证据 |
|---|---|---|
| 2026-12-27 | 初始化清单 / TODO-01 | 根据已有 TODO 和本地实测拆分为可单独验收的事项。PIP 回归：`pnpm -C apps/server exec vitest run src/render/executors.test.ts`（9 tests pass）；`pnpm -C apps/server exec tsc --noEmit` pass；角落像素抽样确认输出包含 PIP 画面。 |
| 2026-12-27 | TODO-02（进行中） | `AssembleSegment.shotRole` 进入渲染层；PIP overlay 以累计镜头时长生成 `enable` 时间窗，仅在 `pip` 段出现；缺少 shotRole 的旧 payload 保留全片 overlay 兼容。集成测试用两段合成验证 B-roll 区间没有绿像素、PIP 区间有绿像素，2s 输出时长通过。完整 A-roll/B-roll 多轨与音频路由仍未闭环。 |
| 2026-12-27 | TODO-02 / TODO-09 | PIP 集成回归扩为 A-roll→B-roll→PIP 三段，逐段抽样确认仅 PIP 段出现 presenter 小窗并核对 3s 时长；补充 MuseTalk 本机补丁状态/备份/安全恢复文档（不含执行恢复或重装）。 |
| 2026-12-27 | TODO-06 | `ReferenceLibraryPanel` 增加逐拍时长/旁白/画面编辑、锁定状态 localStorage 持久化；重生成时按 index 保留锁定镜头；已有编辑计划直接提交成片任务。自动化组件交互测试与稳定 beat ID 仍待补。 |
| 2026-12-27 | TODO-05 | 参考库详情展示已有本地关键帧联系表与时间戳 ASR 分段；明确标注未做多模态自动标签。路径只接受 uploads/reference 下资源。 |
| 2026-12-27 | 回归验收 | `pnpm test` 全工作区通过：server 73 files / 430 passed / 1 skipped，web 226 files / 1259 passed / 7 skipped；其余 workspace 套件通过。`apps/server` 与 `apps/web` TypeScript 检查、`git diff --check` 通过。 |
