# TODO：四大创作模块质量与一致性优化清单

> 状态：进行中；细化后的逐项进度与验收标准以[未完成任务总清单](./TODO-open-items.md)为准。本清单保留原始问题分析和历史执行记录，部分历史状态可能早于后续本地实测结果。
> 日期：2026-12-26
> 范围：**智能生成视频 / 文本转语音（IndexTTS2）/ 数字人口播视频 / 复刻爆款视频** 四大模块的分镜审核、文案—镜头—场景匹配、TTS 读音与声纹一致性、数字人身份与口型一致性、爆款多模态拆解与复刻对齐。
> 关联文档：[local-stack.md](./local-stack.md)、[server-api.md](./server-api.md)、[TODO-m6-indextts2-native-mps-optimization.md](./TODO-m6-indextts2-native-mps-optimization.md)、[gpu-resource-lock-protocol.md](./gpu-resource-lock-protocol.md)

---

## 0. 目标与边界

- **目标**：把当前依赖“生成完再人工抽查”的质量控制，升级为**前置规则/语义拦截 + 声纹/人脸/口型量化指标 + 逐镜复评与单镜重跑**的闭环。
- **不做**：不更换核心模型栈（保留 IndexTTS-2.5 / ComfyUI / FastMetal）；不把 API Key 写入代码、日志或工作流；不绕过 `comfy_compose_and_run` 与 GPU 锁。
- **硬约束**：
  - ComfyUI / FastMetal / IndexTTS2 共用 `~/.openreel/gpu-lock`，重型任务串行执行。
  - `LOCAL_ONLY=1` 时禁止云端图像/视频/BGM/TTS 兜底。
  - 仅使用 `opencode` `*-free` 模型池做 LLM 审校与视觉复评。
  - 安装节点、下载数 GB 模型（如 MuseTalk / LatentSync / InsightFace 权重）、覆盖或批量重跑素材前须向用户确认。

---

## 1. 现状诊断基线（2026-12-26 代码核查）

| 模块 | 已有能力 | 已定位的关键缺口 / Bug |
|---|---|---|
| 智能生成视频 | 480p→720p 人工门禁、Look 扫描（白闪/重复帧/长静止/黑屏）、EBU R128 响度、`checkPlanStructure()` | `VideoEvalService.visionReview()` 全片只抽 3 帧 `[0.2, 0.5, 0.8]` 且未传入每镜 `narration`/`visualPrompt`；无生成前分镜语义审核与首帧审图闸门；`t2i-ref-ipadapter.json` 硬编码 `FACEID` 预设且仅使用 `__REF_IMAGE_1__` |
| 文本转语音（IndexTTS2） | 文本完整性检测、`tts-quality.ts`、`tts-verify.ts`（本地 venv 已装 `mlx_whisper`）、自带 `campplus_cn_common.bin` 权重 | 无**声纹/音色一致性**校验；`cinematic.adapter.ts` 漏调 `applyPronunciationMap()`；ASR 阈值 `0.58` 过松且每段冷启 Python；`.env` 中 `INDEXTTS2_CHUNK_CHARS=400` 偏大、`top_p=0.85/top_k=40` 偏散；容器路径 `/samples/...` 导致 `cacheIdentity()` 无法感知原文件覆盖 |
| 数字人口播视频 | 人设/服装/场景预设、`probeLipSyncQuality()`（时长漂移/冻帧/黑屏） | **Bug**：`live.service.ts` 写入的 `referenceImage` 被 `cinematic.adapter.ts` 的 `findUserKeyframe()` 当作原样关键帧直接跳过生图；`lipsync.json` 仍为占位模板（`/api/videogen/lipsync` 返回 409）；无口型同步度与人脸 ID 相似度检测 |
| 复刻爆款视频 | `ffprobe` 时长 + `gt(scene,0.3)` 切点、LLM 结构化拆解入库 | `reference.service.ts` 传 `videoPath` 时不做 ASR 转写、不抽关键帧做视觉分析、不分析音频；`remixPlan()` / `remixJob()` 跳过 `PromptDirectorService.direct()`；无「原片拍 ↔ 复刻镜」对齐评分与对照审阅 UI |

---

## 2. 按优先级执行的 TODO 清单

### P0 — 立刻止血修复（低成本、无需下载大模型）

#### P0-1 修复数字人参考图被劫持为原样关键帧的 Bug
- **问题定位**：
  - `apps/server/src/videogen/live.service.ts`（约 L266-L273）向每镜写入 `referenceImage: faceImage`，同时又要求换装/换场景。
  - `apps/server/src/videogen/cinematic.adapter.ts`（约 L284-L291、L664-L672）中 `findUserKeyframe(scene)` 依次检查 `scene.mediaAssetRef`、`scene.referenceImage`、`scene.shotSpec?.referenceImage`，只要文件存在就原样作为首帧，**跳过角色锚点、IPAdapter、换装和换场景生图**。
- **任务**：
  - [x] 修改 `live.service.ts`：不再把人脸图塞进 `scene.referenceImage`，改写到 `scene.shotSpec = { ...(scene.shotSpec ?? {}), referenceImage: faceImage, referenceRole: "character" }`。
  - [x] 修改 `cinematic.adapter.ts` 的 `findUserKeyframe()`：仅把 `mediaAssetRef` 与非 `character`/`style` 角色的显式关键帧当作原样首帧；`referenceRole === "character"` 或 `"style"` 一律进入 `references` 数组交给 ComfyUI 参考生图（`t2i-ref-ipadapter.json` / img2img）。
  - [x] 补充单测：断言 `referenceRole: "character"` 时 `imageEngine !== "user-keyframe"` 且 `references` 包含参考人脸路径；断言 `keyframe` 模式仍原样复用。（`cinematic.adapter.test.ts` + 既有 `live.service.test.ts`）
- **验收**：运行 `live.service.test.ts` 与 `cinematic.adapter.test.ts` 全通过；实测 `/api/videogen/live` 换装/换场景提示词能进入生图调用且 `prepare()` 不再空跑。

#### P0-2 统一视频旁白读音映射入口
- **问题定位**：`apps/server/src/tts/tts.module.ts`（约 L208）与旧路由 `voiceover/run` 调用了 `applyPronunciationMap()`，但 `apps/server/src/videogen/cinematic.adapter.ts`（约 L239）直接调用 `toSpokenNarration(scene.narration)`，漏掉了读音映射。
- **任务**：
  - [x] 在 `cinematic.adapter.ts` 合成旁白前统一经过 `applyPronunciationMap()` → `toSpokenNarration()` → `ensureTerminalPunctuationForSpeech()`（已通过 `prepareSpokenNarration()` 共享 helper）。
  - [x] 确认 `tts-pronunciation.ts` 中默认表覆盖常用易错缩写与行业术语，支持从配置/环境变量热扩展多音字与专有名词。
  - [x] 补充单测：含 `LLM` / `FDE` / `API` / `AI Agent` 的分镜旁白在交给 `tts.synthesize()` 前已完成替换。（`tts-pronunciation.test.ts`）
- **验收**：相关单测通过；生成含英文缩写的视频分镜日志中可见标准化后的朗读文本。

#### P0-3 修复 `VideoEvalService.visionReview()` 盲审问题
- **问题定位**：`apps/server/src/videogen/video-eval.service.ts`（约 L316-L377）全片只取 `[0.2, 0.5, 0.8]` 三帧，且 prompt 只含 `plan.options.title` 和 `durationSec`，未传入任何 `narration` / `visualPrompt` / `characters` / `continuityBible`。
- **任务**：
  - [x] 改为按 `plan.scenes` 的累计 `durationSec` 区间抽帧（每镜至少取中点帧；镜头 >4s 时取首/中/尾或上限可控，避免超长片撑爆多模态上下文，必要时分批评审）。
  - [x] Prompt 中为每张帧附上对应镜头编号、`narration`、`subtitle`、`visualPrompt`、`characters` 与 `continuityBible`。
  - [x] 返回结构化逐镜评审结果 `sceneReviews: [{ index, contentMatch, visualQuality, continuity, issues, suggestion }]`，并汇总回顶层 `sync` / `issues` / `suggestions`。
  - [x] 更新 `video-eval.service.test.ts` 验证抽帧时间点覆盖所有镜头区间且 prompt 包含文案/画面描述。
- **验收**：单测通过；对一条 3 镜成片执行 `POST /api/videogen/jobs/:id/eval` 后，`eval.vision` 能准确指出哪一镜与文案不符。

#### P0-4 复刻计划补齐 `PromptDirectorService` 规范化
- **问题定位**：`apps/server/src/reference/reference.service.ts`（约 L140-L197）中 `remixPlan()` 和 `remixJob()` 直接返回 `normalizeRemixPlan(...)` / 写入 `videogen.create(plan)`，跳过了 `PromptDirectorService.direct()`，导致复刻视频缺少角色圣经、`CINEMATIC_LAW`、英文 `promptPack` 与固定 `seed`。
- **任务**：
  - [x] 在 `reference.module.ts` / `ReferenceService` 注入 `PromptDirectorService`。
  - [x] `remixPlan()` 归一化后自动调用 `this.director.direct(plan, { skills, text: topic })`（LLM 离线时自动走 `withDeterministicPacks` 不阻塞）。
  - [x] 补充 `reference.service.test.ts` 用例确认复刻产物每镜均带有 `promptPack`（`image`/`video`/`negative`/`seed`）。
- **验收**：单测通过；`POST /api/reference/remix/plan` 返回的分镜中每镜 `promptPack` 非空且含角色锁/电影约束。

#### P0-5 收紧 IndexTTS2 参数与声纹缓存失效机制
- **问题定位**：
  - `apps/server/.env` 当前 `INDEXTTS2_CHUNK_CHARS=400`（源码注释安全值为 280）、`INDEXTTS2_TEMPERATURE=0.8`、`INDEXTTS2_TOP_P=0.85`、`INDEXTTS2_TOP_K=40`；长块与高采样随机性会抬高错读、漏读与音色漂移概率。
  - `apps/server/src/tts/indextts2.adapter.ts`（约 L316-L329）的 `cacheIdentity()` 对 `/samples/voices/男声1.wav` 等容器路径直接 `fs.statSync()` 失败，退化为只按路径哈希——原地替换参考音频文件时旧缓存不会失效。
  - `services/indextts2/serve.py` 请求体中的 `style` 字段当前未参与推理，容易造成调用方误解；`services/indextts2/voices/` 当前为空。
- **任务**：
  - [x] `INDEXTTS2_CHUNK_CHARS` 已确认当前为 `280`（处于建议上限内，无需下调）。
  - [x] 已通过 envsitter 收紧采样参数：`TEMPERATURE=0.65`、`TOP_P=0.8`、`TOP_K=30`（`EMO_GAIN` 保持未显式覆盖，代码/服务默认生效）。A/B 实机错读率/耗时待后续样本记录。
  - [x] 修复 `cacheIdentity()`：复用 `hostPathForReference()` 把 `/voices/...`、`/samples/...` 映射回宿主机路径参与 `size+mtimeMs + sha1` 计算；仍不可读时回退路径+提示使用 `INDEXTTS2_VOICE_REVISION`。（`indextts2.adapter.ts`）
  - [x] 清理 `serve.py` 中未使用的 voice `style` 字段（API 仍兼容接收，内部不再透传）。
  - [ ] 核查 `services/indextts2/voices/` 资产规范，明确默认音色文件与 `INDEXTTS2_VOICE_MAP` 命名对齐（需确认目标命名/资产）。
  - [ ] 核查 `apps/server/comfy-workflows/t2i-ref-ipadapter.json` 与当前 `COMFYUI_CHECKPOINT=Realistic_Vision_V6.0_NV_B1_fp16.safetensors`（SD1.5）的节点/权重兼容性：确认 `FACEID` LoRA 与 InsightFace 是否已就绪，或提供标准 IPAdapter plus 回退模板，避免静默退回无参考图生图。
- **验收**：替换参考 wav 后同一文本缓存未命中并重新合成；`tts-chunk-cache.test.ts` 与 `indextts2.adapter.test.ts` 通过；ComfyUI 参考生图日志无回退告警。

---

### P1 — 补齐核心自动质量闸门（把返工拦在生成前/分段时）

#### P1-1 智能生成视频：新增闸门 1（分镜文本 Pre-flight 语义审核）
- **目标**：零 GPU 成本拦截“文不对画、场景跳戏、漏绑角色、单镜过载”。
- **任务**：
  - [x] 新增 `plan-audit` 服务（`apps/server/src/videogen/plan-audit.service.ts`，规则校验 + 免费池 LLM 逐镜打分）；已接入 `POST /api/videogen/plans/audit`、`proposal.proposePlan()`、`reference.remixPlan()` 与 `script.service.ts` 分段生成主路径（rules 默认，非阻塞，结果挂 `plan.audit`/job state）。检查：
    - 台词核心实体/动作/情绪是否在 `visualPrompt` 与 `promptPack.image` 中对应体现；
    - 相邻镜头地点、时间、光线、色温是否与 `continuityBible` 冲突；
    - 台词/画面出现的角色是否已写入 `scene.characters`（避免漏挂锚点图）；
    - 单镜是否包含多个切镜或跨场景转折；
    - `durationSec` 是否匹配实际语速估算（中文约 4.2 字/秒，结合 `INDEXTTS2_SPEED`）。
  - [x] 返回结构化结果 `{ ok, score, scenes: [{ index, status: "pass"|"warn"|"fail", issues[], suggestion }] }`，不阻塞人工强制跳过，但高危项默认标红。
  - [x] 前端分镜确认卡展示逐镜审核标记（已有）。`RenderedVideoCard` 增加“重跑问题镜头”按钮：按 audit fail/warn 或 sceneStatus=failed 且未锁定的镜头顺序触发 `regenerateScene()`；单镜锁定/重生成已存在。仍可补“锁定全部通过镜头”快捷操作。
- **验收**：构造一条故意“台词讲部署、画面写海边散步”的分镜计划，Pre-flight 准确标出 `fail` 并给出修改建议。

#### P1-2 智能生成视频：新增闸门 2（首帧关键帧审图，先审图再做视频扩散）
- **目标**：避免把几分钟的 I2V/FLF2V 算力浪费在跑偏、崩脸或带文字的首帧上。
- **任务**：
  - [x] 在 `cinematic.adapter.ts` 生成 `still` 并完成 `normalizeStillResolution()` 后、调用 FastMetal/ComfyUI 视频生成前，插入首帧审核钩子（可通过 `VIDEOGEN_KEYFRAME_AUDIT=1|0` 控制；`VIDEOGEN_KEYFRAME_AUDIT_MIN_SCORE`/`_RETRIES` 可配）。
    - 多模态 LLM 检查：主体与场景是否匹配 `visualPrompt`/`narration`、是否有乱码文字/水印/畸形手脸/幻灯片卡通感。
    - 人脸 ID 相似度（与锚点图比对）仍待 P2-2。
  - [x] 不合格自动换 `seed` 重生首帧（最多 2 次）；仍不合格则写入 `sceneWarnings`（严格阻断待后续开关）。
  - [x] 记录每次首帧得分与重试次数到 `clip.kind_meta.keyframeAudit`，便于复盘。
- **验收**：模拟坏首帧（黑图/不匹配图）时能触发自动换 seed 重生，且未通过时可阻止进入耗时 I2V。

#### P1-3 IndexTTS2：补齐声纹/音色一致性校验（零新大模型下载）
- **现状依据**：`services/indextts2/checkpoints/hf_cache/campplus_cn_common.bin` **已存在于本地磁盘**（IndexTTS2 自带声纹提取权重）；当前 `.venv` 未安装 `resemblyzer`/`speechbrain`。
- **任务**：
  - [x] 优先复用本地 `campplus_cn_common.bin` 编写声纹相似度脚本/端点（输入 `reference_wav` + `generated_wav`，输出余弦相似度 `0..1`）；先用现有 `samples/voices/男声1.wav` 与同音色/异音色样本各跑 5 条标定阈值（建议起点 `0.75`）。(代码已落地：`serve.py` `/verify-speaker` + `tts-verify.ts` 本地 campplus fallback；实机阈值标定待样本 A/B)
  - [x] 在 `indextts2.adapter.ts` 的 `synthesizeChunk()` 质检流程中加入声纹校验（`INDEXTTS2_VERIFY_SPEAKER=1`，默认开启，可配置 `INDEXTTS2_MIN_SPEAKER_SIM`）：
    - 低于阈值时自动微调参数重试（如降低 `emo_alpha` / 切换更稳的 `temperature`），防止情绪指令过强导致变声。
  - [x] 长文任务记录首段通过音频的声纹与平均基频（F0），后续每段同时与**参考音频**和**首段音频**比对，防止跨段音色/语调渐漂。(已实现首段+参考双比对；F0 统计未落地)
  - [x] 在 `tts_job_segments` 账本与前端 `TtsJobsCard` 展示每段 `textSimilarity` 与 `speakerSimilarity`。（前端已展示完成段的平均文本/声纹相似度；阈值实机标定仍待样本）
- **验收**：用错音色样本负例测试能稳定拦截并触发重试；同音色正例测试稳定通过，账本可见数值。

#### P1-4 IndexTTS2：升级 ASR 内容校验（提阈值、实体必匹配、常驻化）
- **问题定位**：`apps/server/src/tts/tts-verify.ts` 默认 `INDEXTTS2_VERIFY_MIN_SIMILARITY=0.58` 过松；`transcribeWithPython()` 每段每次重试都冷启 Python 子进程加载 Whisper 模型。
- **任务**：
  - [x] 增加**关键实体必匹配**检查：正则抽取预期文本中的数字、年份、百分比、金额、英文缩写与自定义专有名词，转写结果出现漏读或数值差异时直接判失败。(已加 `checkCriticalTokens()` 数字必匹配；英文缩写/自定义专有名词表待扩展)
  - [x] 建立**预期文本归一化等价表**（对齐 `applyPronunciationMap()`，如 `A I G C` ↔ `AIGC`、`大语言模型` ↔ `LLM`），降低误杀后再将默认相似度阈值从 `0.58` 提升至 `0.80~0.85`（或引入中文 CER 字错率 ≤ 0.12）。(已加 `normalizePronunciationEquivalence()`，默认阈值提到 0.82)
  - [x] 失败重试策略优化：若连续 2 次因同一位置出错，将该段按标点再拆小重合成，避免盲目原样重试。(adapter: verify-mismatch/speaker-mismatch 后自动按标点拆小段重试，<=40 字停止)
  - [x] 性能改造：将 `mlx_whisper` 校验改为常驻服务（挂到 `serve.py` 独立 `/verify` 或本地常驻 Python worker），避免冷启加载模型；顺便支持返回句/词级时间戳供字幕对齐与 PPT/口播切片复用。(serve.py 已加 `/verify`/`/verify-speaker`，adapter/tts-verify 优先 HTTP；时间戳已支持)
  - [x] 参考音频准入体检：在 `serve.py` 加载或切换参考 wav 时校验时长（推荐 5–10s）、单声道、静音占比、削波与底噪（SNR），不达标给出明确警告。(serve.py resolve_reference 已加 ffprobe+silencedetect/volumedetect 非阻塞告警)
- **验收**：故意把数字/关键缩写读错的测试音频会被稳定拦截；长文 10 段连续复验不再重复冷加载 Whisper，单段复验耗时显著下降。

#### P1-5 爆款复刻：补齐多模态拆解（音频转写 + 视觉联系表）与对照评分
- **问题定位**：`apps/server/src/reference/reference.service.ts` 在传入 `videoPath` 时仅获取 `ffprobe` 时长与 `gt(scene,0.3)` 切点；无台词转写、无画面抽帧、无音频节奏分析。
- **任务**：
  - [x] 拆解管道新增**音频分析**（可复用 P1-4 的常驻 `mlx_whisper`）：提取带时间戳转写、前 3 秒钩子原句、每拍语速（字/秒）、停顿分布及响度/BGM 情绪线索。(reference.service.analyze 已对 videoPath 做 ffmpeg 抽音+本地 ASR 转写，写入 transcript/transcriptSegments 并喂给 LLM；语速/停顿/响度细指标待补)
  - [x] (部分) 拆解管道新增**视觉分析**：按切点（每拍取中点帧，长拍取首/尾）生成联系表（复用 `look.service.ts` 的 `buildContactSheet`），交给多模态 LLM 识别真实景别、运镜方向、主体数量、构图、字幕/花字位置与口播/B-roll 形态。(已抽取关键帧+ffmpeg tile 联系表并存 keyframePaths/contactSheetPath；多模态 LLM 视觉标签待补)
  - [x] 将「切点时间 + 转写 + 视觉标签」一并喂给爆款拆解 LLM，提高 `hook`/`rhythm`/`cameraMoves`/`retentionTricks`/`replicationFormula` 准确度；并把提取到的 `transcript` 与联系表路径存库供预览。(已喂入 transcript/cuts；视觉标签/联系表待补)
  - [x] 新增**复刻对齐评分** `computeRemixFidelity(analysis, remixPlan)`：检查拍数误差、各拍时长占比偏差（建议 ≤ 20%）、前 3 秒钩子信息密度、张力曲线峰值位置与 CTA 位置。(已在 `reference.types.ts` 实现并由 `remixPlan()` 返回 `fidelity`)
  - [x] (部分) 升级 `apps/web/src/components/editor/ai-studio/ReferenceLibraryPanel.tsx`：展示「原片拍 ↔ 复刻镜」左右对照表与对齐评分，支持逐拍微调/锁定后再排队成片。（已实现对照、逐拍编辑、锁定持久化及提交；组件交互测试和稳定 beat ID 仍待补）
- **验收**：仅传一个本地 `videoPath`（不手贴文案）即可产出含真实台词、景别与钩子类型的拆解报告；复刻计划生成后显示对齐分与偏差拍点。

---

### P2 — 重型能力补完（需用户确认模型/依赖安装）

#### P2-1 接入真实口型驱动工作流（替换占位 `lipsync.json`）
- **现状（2026-12-27 更新）**：`apps/server/comfy-workflows/lipsync.json` 是 `MuseTalkRun + SaveImage` API 工作流（无 VHS 依赖，含 `__VIDEO_PATH__/__AUDIO_PATH__/__PREFIX__` token）。本轮 `comfy_validate_workflow` 静态校验为 `ok=true`、`missingNodes=[]`、`missingModels=[]`；这只证明当前节点/模型可被发现，不等于重新完成推理验收。MuseTalk 节点可在 ComfyUI `/object_info` 中发现，但本机 ComfyUI Python 3.13 环境仍有 `mmdet` 缺失、`chumpy` 导入报 `inspect.getargspec` 不存在；需核对这些是否为当前节点路径的硬依赖。TTS health 的 `fallback=macos-say` 也不满足 IndexTTS2 正式验收条件。LatentSync 未安装（用户选择 MuseTalk）。
- **前置确认**：安装 MuseTalk / LatentSync / MuseTalk-MLX 节点与权重涉及数 GB 下载，**执行前须先向用户确认**并走白名单工具（`comfy_auto_install_deps` / `bootstrap.mjs --yes`）。本轮用户已确认 MuseTalk 下载/安装与“不要人工介入”。
- **任务**：
  - [x] 在 M6 本地打通 1 套真实口型引擎（ComfyUI MuseTalk 节点，API 格式 `lipsync.json`，保留 token）。
  - [x] 确保驱动音频流程为：**干声 TTS → 口型渲染 → 回混 BGM**；本地短样片机械链路已用 IndexTTS2、MuseTalk 和授权 Pixabay BGM 实测通过，口型自然度仍待人工目检。
  - [x] 产出 **30 秒口播样片**机械验收：`/tmp/musetalk_sample30s.mp4`（30.0s、512x512、25fps、750帧、aac、非静音，ffprobe 通过）；prompt `9c1b4889-38f3-4ad6-9eaf-c51cdf20fb50`。**待人工目检口型自然度/无黑帧冻帧**。
- **验收**：已实测 `GET /api/videogen/comfyui/environment` 返回 `lipSyncReady=true`，并通过 `/api/videogen/lipsync` 短样片 HTTP 链路；30s 专项样片机械验收通过。口型自然度仍待人工目检。
- **2026-12-27 进度（用户确认 MuseTalk，下载目标 /Volumes/HD）**：
  - [x] `comfy_auto_install_deps`(dryRun) 确认可安装节点 `ComfyUI-MuseTalk` (chaojie/ComfyUI-MuseTalk) -> `/Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk`。
  - [x] 节点已 clone；依赖阻塞已通过“方案1补丁”绕过（不再依赖 mmpose/xtcocotools/mmcv 构建链）：`musetalk/utils/preprocessing.py` 改为可选 mmpose + face-detection bbox fallback（保留 bbox_shift）；`face_parsing/__init__.py`、`blending.py`、`models/unet.py`、`models/vae.py`、`nodes.py` 做 Mac/CPU/MPS 兼容与 torch.load 兼容修复；备份 `*.bak_p2_lipsync`。ComfyUI 重启后节点加载成功（`3.4s: /Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk`，`/object_info/MuseTalkRun` 可见）。
  - [x] 已通过白名单/已确认下载补齐模型：`diffusers/TMElyralab/MuseTalk/` 下 `musetalk/*`、`dwpose/dw-ll_ucoco_384.pth`、`sd-vae-ft-mse/*`；补 `face-parse-bisent/{resnet18-5c106cde.pth,79999_iter.pth}`（hf-mirror）；补 `whisper/tiny.pt`（OpenAI whisper 原始 URL）；`~/.cache/torch/hub/checkpoints/s3fd-619a316812.pth`。
  - [x] 服务端接线：`generateLipSync()` 修复静帧→视频路径构建顺序；`toMp4()` 支持 ComfyUI SaveImage 序列（`%05d_`）并按起始帧号编码；`lipsync.json` 去掉缺失 VHS 节点依赖。
  - [x] 实机 HTTP `/api/videogen/lipsync` 短样片与干声→口型→回混 BGM 链路已机械验收（具体结果见 `docs/TODO-open-items.md`）。
  - [ ] 仍待：长片/真实人像口型自然度人工目检；LatentSync 仅在效果不足时再评估。

#### P2-2 升级口型与数字人身份量化质检（`probeLipSyncQuality`）
- **问题定位**：`apps/server/src/videogen/videogen.module.ts`（约 L637-L667）目前只测 `durationDriftSec`、`freezeRatio`、`blackRatio`。
- **任务**：
  - [x] 增加轻量 ffmpeg 嘴部帧差 `mouthMotionScore` 代理并在 lipsync 结果中暴露；该代理不等同于 SyncNet/MediaPipe 同步量化。
  - [x] 增加**轻量口型—音频同步筛查**：`scripts/lipsync_sync_score.py` 以 ffmpeg 抽取固定下脸 ROI 帧差与音频 RMS 包络，互相关估计偏移；两条 lipsync 服务路径把结果放入 `audioSync`，仅在相关置信度 `>=0.35` 且 `|offset|>100ms` 时加 warning。stdlib 单测覆盖 0ms、合成 500ms 延迟、常数信号拒绝。**这是运动代理启发式，不是 SyncNet/唇形识别；尚无真实成片 A/B，不得作为自动拦截或准确率结论。**
  - [ ] 增加**唇周清晰度与抖动检测**：裁嘴部 ROI 计算帧间拉普拉斯方差（防糊嘴）与边界闪烁。
  - [ ] 增加**人脸 ID 一致性检测**（与 P1-2 共用）：每镜抽帧与参考人脸做 ArcFace/InsightFace 余弦相似度（建议门槛 `≥ 0.60`），并检测头部大角度偏转（侧脸 >30° 时告警易崩嘴）。
  - [ ] 在数字人成片卡片上回显上述指标与异常时间段。
- **验收**：当前仅完成信号函数合成序列测试；仍须对真实短片和人为音频平移 500ms 的媒体负例做 A/B，人工确认假阳性/假阴性。更换他人脸负例、人脸 ID 检测、嘴部清晰度/闪烁检测、前端回显均未完成，因此 P2-2 整体仍为进行中。

#### P2-3 数字人内容分轨编排（A-roll 口播 + B-roll / PPT）
- **目标**：解决“同一个口型视频硬演复杂剧情导致口型、动作、场景三崩”的问题。
- **任务**：
  - [x] 在脚本/分镜阶段增加镜头类型标记 `shotRole: "aroll" | "broll" | "pip"`：
    - `aroll`：固定正脸机位、稳定光照的真口型数字人（用于钩子、核心观点、金句、CTA）；
    - `broll`：纯视觉场景画面 + 数字人干声旁白（用于案例、环境、动作展示）；
    - `pip`：PPT/数据画面 + 角落数字人小窗（复用现有 `/api/videogen/ppt` 的 `presenter` 逻辑）。
    (已在 plugin-sdk 类型存在基础上：live.service 默认标记 aroll；ppt.service 在 presenter 模式标记 pip，否则 broll；plan-audit 已携带 shotRole)
  - [x] 渲染层按 `shotRole` 时间窗只在 `pip` 镜叠加 presenter 小窗；A-roll→B-roll→PIP 三段回归通过。独立 B-roll 插入/多轨音频路由仍待实现。
  - [ ] 建立**一人一档案**（正脸参考图 + 固定 `seed` + 固定 `voiceId` + 外观圣经 + 默认情绪基线），在任务创建时一键锁定。
  - [x] (部分) 情绪联动：分镜中的 `emotion` 标签同时传入 TTS（`emo_vector`）与数字人表情/动作提示词，避免文案情绪与面部表情割裂。(cinematic.adapter 已传 scene.emotion 到 TTS；数字人表情/动作提示词联动待补)
  - [ ] 时间基准锁定：所有口播镜头严格以**实测 TTS 时长**反推口型视频与 B-roll 切点。
- **验收**：一条 60s 口播成片能自动完成 A-roll ↔ B-roll/PPT 切换，声音/人脸/情绪前后连贯且口型仅在 `aroll`/`pip` 段驱动。

---

## 3. 按模块交叉索引

- **智能生成视频**：P0-2（旁白读音）、P0-3（逐镜视觉复评）、P0-5（IPAdapter/SD1.5 核查）、P1-1（分镜 Pre-flight）、P1-2（首帧审图）
- **文本转语音（IndexTTS2）**：P0-2（统一读音表）、P0-5（分块/采样/缓存键/参考音路径）、P1-3（CAM++ 声纹校验）、P1-4（ASR 升级与常驻化）
- **数字人口播视频**：P0-1（修 `findUserKeyframe` Bug）、P1-2（人脸 ID 校验）、P2-1（真实 MuseTalk/LatentSync）、P2-2（口型/清晰度/ID 质检）、P2-3（A-roll/B-roll 分轨与情绪联动）
- **复刻爆款视频**：P0-4（补 `PromptDirectorService`）、P1-1（复刻后过 Pre-flight）、P1-5（多模态拆解 + 对齐评分 + 对照 UI）

---

## 4. 通用验证命令参考

```bash
# 服务端单元测试（按改造模块跑）
pnpm -C apps/server test

# TTS 健康与全链路 smoke
curl -s http://127.0.0.1:8787/health | jq
node scripts/tts-smoke.mjs --mode all --base http://127.0.0.1:4000 --tts http://127.0.0.1:8787

# ComfyUI 与口型工作流就绪状态
curl -s http://127.0.0.1:4000/api/videogen/comfyui/environment | jq

# 技能同步校验
node scripts/sync-agent-skills.mjs --check

# 重跑某条成片的质量自检（含逐镜 eval 与 Look 联系表）
curl -s -X POST http://127.0.0.1:4000/api/videogen/jobs/<jobId>/eval | jq
```

---

## 5. 变更与实测记录

> 每完成一项 TODO，在此追加：日期、条目编号、关键指标前后对比（错读率 / 声纹相似度 / 人脸相似度 / 复评耗时 / ffprobe 证据 / job id）。

| 日期 | 条目 | 实测结果 / 证据 |
|---|---|---|
| 2026-12-26 | 基线建立 | 完成四大模块代码核查并形成本清单，待按 P0 → P1 → P2 推进 |
| 2026-12-26 | P0-4/P1-3/P1-4/P1-5(部分) | 注入 PromptDirector 到 remixPlan（P0-4，单测通过）；serve.py 新增 `/verify`/`/verify-speaker`（CAM++）；tts-verify 增加归一化等价/关键数字必匹配/默认阈值 0.82/HTTP 优先 ASR；indextts2.adapter 在段落质检后增加声纹相似度门禁（参考+首段漂移）并写入 checks/ledger；reference.types 新增 `computeRemixFidelity` 并由 remixPlan 返回。验证：`vitest run apps/server/src/tts/tts-verify.test.ts apps/server/src/videogen/plan-audit.service.test.ts apps/server/src/reference/reference.service.test.ts` 21 tests pass；`pnpm -C apps/server exec tsc --noEmit` pass。待办：P1-4 重试拆分/参考音频体检、P1-5 多模态拆解+UI、P2 MuseTalk/InsightFace（需用户确认下载）。 |
| 2026-12-27 | P1-4/P1-5(续) | serve.py `resolve_reference` 增加参考音频准入体检（ffprobe 时长/声道 + ffmpeg silencedetect/volumedetect 削波/静音占比，非阻塞告警）；reference.service.analyze 对 videoPath 增加 ffmpeg 抽音+本地 ASR 转写（带时间戳）并把 transcript/transcriptSegments 写入 payload、作为 LLM 输入与 hook 回填。验证：`pnpm -C apps/server exec tsc --noEmit` pass；`vitest run apps/server/src/reference/reference.service.test.ts apps/server/src/tts/tts-verify.test.ts` 13 tests pass。 |
| 2026-12-27 | P0-1/P0-2/P0-3/P1-1/P1-2(收口) | P0-1：确认 live.service 写 `shotSpec.referenceRole=character` + cinematic.findUserKeyframe 跳过 character/style；补 `cinematic.adapter.test.ts` 用例。P0-2：确认 `cinematic.adapter` 使用 `prepareSpokenNarration()`（发音映射+口播归一+终止标点）；补 `tts-pronunciation.test.ts`。P0-3：`video-eval.service.ts` 按镜头区间抽帧（>4s 首/中/尾）、prompt 携带 narration/visualPrompt/characters/continuityBible、返回 sceneReviews；补 `video-eval.service.test.ts`。P1-1：新增 `plan-audit.service.ts` + 测试，接入 `POST /videogen/plans/audit`、`proposal.proposePlan()` 与 `reference.remixPlan()`（rules 默认非阻塞）。P1-2：cinematic 首帧审图结果写入 `clip.kind_meta.keyframeAudit`。待验证：本轮需跑 tsc + 定向 vitest。 |
| 2026-12-27 | P1-4/P1-5(续2) | indextts2.adapter 对 text/speaker verify 失败增加按标点拆小段重试（避免原样盲重试）；reference.service.analyze 增加切点中点关键帧抽取与 ffmpeg contact-sheet 生成，结果写入 payload。验证：`pnpm -C apps/server exec tsc --noEmit` pass；`vitest run apps/server/src/reference/reference.service.test.ts apps/server/src/tts/tts-verify.test.ts` 13 tests pass。 |
| 2026-12-27 | P2-3(部分) | P2-3 代码标记：live.service 默认写入 `shotRole=aroll`（保留 host 参考身份）；ppt.service 按 presenter 写入 `shotRole=pip/broll`；确认 scene.emotion 已传入 TTS。验证：`pnpm -C apps/server exec tsc --noEmit` pass；`vitest run apps/server/src/reference/reference.service.test.ts apps/server/src/videogen/plan-audit.service.test.ts` 9 tests pass。 |
| 2026-12-27 | P1-1/P1-5 前端(部分) | StoryboardPlanCard 增加 Pre-flight 审核按钮（调用 `/api/videogen/plans/audit`）与逐镜 pass/warn/fail 标记+问题/建议；ReferenceLibraryPanel 展示 remix fidelity 分数/问题与原片拍↔复刻镜对照表（时长偏差>20%高亮）。验证：`pnpm -C apps/web exec tsc --noEmit` pass。 |
| 2026-12-27（续，代码收口） | P0-5/P1-1/P1-4 | `indextts2.adapter.ts` cacheIdentity 增加宿主机引用音频 sha1（size+mtime+sha1）防同路径换音色命中旧缓存；同段 text-verify 连续2次失败/重试耗尽抛 TtsTextVerifyError 触发按标点拆分重合成。`script.service.ts` 接入 PlanAuditService rules 审核（非阻断，audit 挂 plan/state）。`services/indextts2/serve.py` 清理未使用 style 字段内部透传（API 仍兼容接收）。验证：`pnpm -C apps/server exec tsc --noEmit` pass；定向 vitest 6 files / 36 tests pass。 |
| 2026-12-27（续2，自动执行） | P0-5/P1-1/P1-4 | 按“全部执行、不要人工介入”继续：envsitter 收紧 `INDEXTTS2_TEMPERATURE=0.65`、`INDEXTTS2_TOP_P=0.8`、`INDEXTTS2_TOP_K=30`（CHUNK_CHARS 已为280）；扩展默认发音表（ASR/OCR/GPU/CPU/NPU/SDK/CLI/URL/HTTP/HTTPS/JSON/SQL/CSV/PDF/PPT/ROI/KPI/CRM/ERP 等）；RenderedVideoCard 增加“锁定通过镜头/重跑问题镜头”按钮（基于 plan.audit + sceneStatus，顺序调用 updateScene/regenerateScene）。验证：server+web `tsc --noEmit` pass；定向 vitest 2 files/10 tests + 6 files/36 tests pass。未执行 P2 下载/安装（GB模型/ComfyUI节点需白名单安装与明确确认，且有失败回滚风险）。 |
| 2026-12-27（续3，P2-1/P2-2轻量） | P2-1/P2-2/P1细化 | 按“建议顺序继续执行”：启动本地 indextts2 容器（已有镜像，cpu，health ok）；干声(macOS say Tingting 5.43s，indexTTS2 /tts 直调120s超时未产出)→`POST /api/videogen/lipsync` 成功产出 5.48s 768x768 25fps mp4（drift 0.054s, freezeRatio=0, blackRatio=0, ffprobe 133帧 h264+aac）→ffmpeg 回混合成测试床音轨（合成正弦低频床，**非 Pixabay 授权音乐，仅管道验收**）得到 `/tmp/e2e_lipsync_bgm_mix.mp4` 5.426s。P2-2 轻量：`videogen.module.ts` probeLipSyncQuality 增加 mouthMotionScore（下脸区域帧差 YDIF 均值，ffmpeg，无新依赖）并在 lipsync 返回中暴露。P1-4：`textMismatchSignature` + adapter 同类错读计数 + 回归测试。P1-3：TtsJobsCard 显示平均文本/声纹相似度。验证：server+web tsc pass；定向 vitest 6 files/37 tests pass。未做：人工口型目检、真实 Pixabay BGM 入库、SyncNet/MediaPipe/InsightFace 模型质检、P2-3 分轨编排。 |
| 2026-12-27（续4，P2-1/P2-2再核验） | P2-1/P2-2 | MuseTalk 安装/模型核对：现有 MuseTalk 相关 8 个文件均在本地且已算 SHA-256（文件存在/哈希可复核；无法据此证明未知来源权重可信）；ComfyUI 0.50.0 / Python 3.13.18 可达，`MuseTalkRun` 等节点已在 `/object_info` 注册。`comfy_validate_workflow(lipsync.json)` 返回 `ok=true, missingNodes=[], missingModels=[]`，属于静态校验，不代表推理通过。运行环境探查仍发现 `mmdet` 缺失、`chumpy` 因 Python 3.13 的 `inspect.getargspec` 兼容性报错；白名单安装器对已存在节点目录只 skip，未用手工 pip 绕过。当前 TTS health `fallback=macos-say`，不满足正式 IndexTTS2 验收。P2-2 新增 `scripts/lipsync_sync_score.py`，以 ffmpeg 下脸帧差/RMS 互相关输出 `audioSync` 轻量筛查值；`scripts/test_lipsync_sync_score.py` 3/3 pass（对齐 0ms、合成 500ms lag、常数信号拒绝），`pnpm -C apps/server exec tsc --noEmit` pass，4s synthetic MP4 的 ffmpeg 解码 smoke 可输出 JSON（低置信度 `.2422`，不是样片验证）。未做真实渲染 A/B、口型人工目检、人脸 ID/唇周清晰度/闪烁检测或前端回显；不得将 P2-1/P2-2 标为整体完成。 |
