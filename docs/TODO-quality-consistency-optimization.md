# TODO：四大创作模块质量与一致性优化清单

> 状态：待执行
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
  - [ ] 修改 `live.service.ts`：不再把人脸图塞进 `scene.referenceImage`，改写到 `scene.shotSpec = { ...(scene.shotSpec ?? {}), referenceImage: faceImage, referenceRole: "character" }`。
  - [ ] 修改 `cinematic.adapter.ts` 的 `findUserKeyframe()`：仅把 `mediaAssetRef` 与非 `character`/`style` 角色的显式关键帧当作原样首帧；`referenceRole === "character"` 或 `"style"` 一律进入 `references` 数组交给 ComfyUI 参考生图（`t2i-ref-ipadapter.json` / img2img）。
  - [ ] 补充单测：断言 `referenceRole: "character"` 时 `imageEngine !== "user-keyframe"` 且 `references` 包含参考人脸路径；断言 `keyframe` 模式仍原样复用。
- **验收**：运行 `live.service.test.ts` 与 `cinematic.adapter.test.ts` 全通过；实测 `/api/videogen/live` 换装/换场景提示词能进入生图调用且 `prepare()` 不再空跑。

#### P0-2 统一视频旁白读音映射入口
- **问题定位**：`apps/server/src/tts/tts.module.ts`（约 L208）与旧路由 `voiceover/run` 调用了 `applyPronunciationMap()`，但 `apps/server/src/videogen/cinematic.adapter.ts`（约 L239）直接调用 `toSpokenNarration(scene.narration)`，漏掉了读音映射。
- **任务**：
  - [ ] 在 `cinematic.adapter.ts` 合成旁白前统一经过 `applyPronunciationMap()` → `toSpokenNarration()` → `ensureTerminalPunctuationForSpeech()`（建议抽成共享 helper 供 `tts.module.ts` 与 `cinematic.adapter.ts` 共用）。
  - [ ] 确认 `tts-pronunciation.ts` 中默认表覆盖常用易错缩写与行业术语，支持从配置/环境变量热扩展多音字与专有名词。
  - [ ] 补充单测：含 `LLM` / `FDE` / `API` / `AI Agent` 的分镜旁白在交给 `tts.synthesize()` 前已完成替换。
- **验收**：相关单测通过；生成含英文缩写的视频分镜日志中可见标准化后的朗读文本。

#### P0-3 修复 `VideoEvalService.visionReview()` 盲审问题
- **问题定位**：`apps/server/src/videogen/video-eval.service.ts`（约 L316-L377）全片只取 `[0.2, 0.5, 0.8]` 三帧，且 prompt 只含 `plan.options.title` 和 `durationSec`，未传入任何 `narration` / `visualPrompt` / `characters` / `continuityBible`。
- **任务**：
  - [ ] 改为按 `plan.scenes` 的累计 `durationSec` 区间抽帧（每镜至少取中点帧；镜头 >4s 时取首/中/尾或上限可控，避免超长片撑爆多模态上下文，必要时分批评审）。
  - [ ] Prompt 中为每张帧附上对应镜头编号、`narration`、`subtitle`、`visualPrompt`、`characters` 与 `continuityBible`。
  - [ ] 返回结构化逐镜评审结果 `sceneReviews: [{ index, contentMatch, visualQuality, continuity, issues, suggestion }]`，并汇总回顶层 `sync` / `issues` / `suggestions`。
  - [ ] 更新 `video-eval.service.test.ts` 验证抽帧时间点覆盖所有镜头区间且 prompt 包含文案/画面描述。
- **验收**：单测通过；对一条 3 镜成片执行 `POST /api/videogen/jobs/:id/eval` 后，`eval.vision` 能准确指出哪一镜与文案不符。

#### P0-4 复刻计划补齐 `PromptDirectorService` 规范化
- **问题定位**：`apps/server/src/reference/reference.service.ts`（约 L140-L197）中 `remixPlan()` 和 `remixJob()` 直接返回 `normalizeRemixPlan(...)` / 写入 `videogen.create(plan)`，跳过了 `PromptDirectorService.direct()`，导致复刻视频缺少角色圣经、`CINEMATIC_LAW`、英文 `promptPack` 与固定 `seed`。
- **任务**：
  - [ ] 在 `reference.module.ts` / `ReferenceService` 注入 `PromptDirectorService`。
  - [ ] `remixPlan()` 归一化后自动调用 `this.director.direct(plan, { skills, text: topic })`（LLM 离线时自动走 `withDeterministicPacks` 不阻塞）。
  - [ ] 补充 `reference.service.test.ts` 用例确认复刻产物每镜均带有 `promptPack`（`image`/`video`/`negative`/`seed`）。
- **验收**：单测通过；`POST /api/reference/remix/plan` 返回的分镜中每镜 `promptPack` 非空且含角色锁/电影约束。

#### P0-5 收紧 IndexTTS2 参数与声纹缓存失效机制
- **问题定位**：
  - `apps/server/.env` 当前 `INDEXTTS2_CHUNK_CHARS=400`（源码注释安全值为 280）、`INDEXTTS2_TEMPERATURE=0.8`、`INDEXTTS2_TOP_P=0.85`、`INDEXTTS2_TOP_K=40`；长块与高采样随机性会抬高错读、漏读与音色漂移概率。
  - `apps/server/src/tts/indextts2.adapter.ts`（约 L316-L329）的 `cacheIdentity()` 对 `/samples/voices/男声1.wav` 等容器路径直接 `fs.statSync()` 失败，退化为只按路径哈希——原地替换参考音频文件时旧缓存不会失效。
  - `services/indextts2/serve.py` 请求体中的 `style` 字段当前未参与推理，容易造成调用方误解；`services/indextts2/voices/` 当前为空。
- **任务**：
  - [ ] 将 `apps/server/.env` 中 `INDEXTTS2_CHUNK_CHARS` 调整为 `200~280` 档位（并记录前后错读率/耗时 A/B）。
  - [ ] 评估并收紧稳读采样参数（建议对照测试 `TEMPERATURE=0.65`、`TOP_P=0.75~0.8`、`TOP_K=20~30`、`EMO_GAIN=1.0~1.25`）。
  - [ ] 修复 `cacheIdentity()`：复用 `hostPathForReference()` 把 `/voices/...`、`/samples/...` 映射回宿主机路径参与 `size+mtimeMs`（或 sha1 前缀）计算；仍不可读时提示使用 `INDEXTTS2_VOICE_REVISION`。
  - [ ] 核查 `services/indextts2/voices/` 资产规范，明确默认音色文件与 `INDEXTTS2_VOICE_MAP` 命名对齐；清理或在文档标注 `serve.py` 中未使用的 `style` 字段。
  - [ ] 核查 `apps/server/comfy-workflows/t2i-ref-ipadapter.json` 与当前 `COMFYUI_CHECKPOINT=Realistic_Vision_V6.0_NV_B1_fp16.safetensors`（SD1.5）的节点/权重兼容性：确认 `FACEID` LoRA 与 InsightFace 是否已就绪，或提供标准 IPAdapter plus 回退模板，避免静默退回无参考图生图。
- **验收**：替换参考 wav 后同一文本缓存未命中并重新合成；`tts-chunk-cache.test.ts` 与 `indextts2.adapter.test.ts` 通过；ComfyUI 参考生图日志无回退告警。

---

### P1 — 补齐核心自动质量闸门（把返工拦在生成前/分段时）

#### P1-1 智能生成视频：新增闸门 1（分镜文本 Pre-flight 语义审核）
- **目标**：零 GPU 成本拦截“文不对画、场景跳戏、漏绑角色、单镜过载”。
- **任务**：
  - [ ] 新增 `plan-audit` 服务（可放在 `apps/server/src/videogen/`，同时供 `scripts` / `plans` / `remix/plan` 调用）：规则校验 + 免费池 LLM 逐镜打分，检查：
    - 台词核心实体/动作/情绪是否在 `visualPrompt` 与 `promptPack.image` 中对应体现；
    - 相邻镜头地点、时间、光线、色温是否与 `continuityBible` 冲突；
    - 台词/画面出现的角色是否已写入 `scene.characters`（避免漏挂锚点图）；
    - 单镜是否包含多个切镜或跨场景转折；
    - `durationSec` 是否匹配实际语速估算（中文约 4.2 字/秒，结合 `INDEXTTS2_SPEED`）。
  - [ ] 返回结构化结果 `{ ok, score, scenes: [{ index, status: "pass"|"warn"|"fail", issues[], suggestion }] }`，不阻塞人工强制跳过，但高危项默认标红。
  - [ ] 在前端分镜确认/任务卡片上展示逐镜审核标记，支持**锁定已通过镜头 + 编辑并只重跑失败镜头**（复用现有 `VideogenService.regenerateScene()`）。
- **验收**：构造一条故意“台词讲部署、画面写海边散步”的分镜计划，Pre-flight 准确标出 `fail` 并给出修改建议。

#### P1-2 智能生成视频：新增闸门 2（首帧关键帧审图，先审图再做视频扩散）
- **目标**：避免把几分钟的 I2V/FLF2V 算力浪费在跑偏、崩脸或带文字的首帧上。
- **任务**：
  - [ ] 在 `cinematic.adapter.ts` 生成 `still` 并完成 `normalizeStillResolution()` 后、调用 FastMetal/ComfyUI 视频生成前，插入首帧审核钩子（可通过 `VIDEOGEN_KEYFRAME_AUDIT=1|0` 控制，默认本地有视觉模型时开启）：
    - 多模态 LLM 检查：主体与场景是否匹配 `visualPrompt`/`narration`、是否有乱码文字/水印/畸形手脸/幻灯片卡通感；
    - 有角色锚点时，校验生成图与 `anchor-<id>.png` 的人脸 ID 相似度（与 P2-2 复用同一评估工具）。
  - [ ] 不合格自动换 `seed` 重生首帧（最多 2 次）；仍不合格则写入 `sceneWarnings` 并暂停/标记待人工确认（可选严格模式）。
  - [ ] 记录每次首帧得分与重试次数到 `clip.kind_meta`，便于复盘。
- **验收**：模拟坏首帧（黑图/不匹配图）时能触发自动换 seed 重生，且未通过时可阻止进入耗时 I2V。

#### P1-3 IndexTTS2：补齐声纹/音色一致性校验（零新大模型下载）
- **现状依据**：`services/indextts2/checkpoints/hf_cache/campplus_cn_common.bin` **已存在于本地磁盘**（IndexTTS2 自带声纹提取权重）；当前 `.venv` 未安装 `resemblyzer`/`speechbrain`。
- **任务**：
  - [ ] 优先复用本地 `campplus_cn_common.bin` 编写声纹相似度脚本/端点（输入 `reference_wav` + `generated_wav`，输出余弦相似度 `0..1`）；先用现有 `samples/voices/男声1.wav` 与同音色/异音色样本各跑 5 条标定阈值（建议起点 `0.75`）。
  - [ ] 在 `indextts2.adapter.ts` 的 `synthesizeChunk()` 质检流程中加入声纹校验（`INDEXTTS2_VERIFY_SPEAKER=1`，默认开启，可配置 `INDEXTTS2_MIN_SPEAKER_SIM`）：
    - 低于阈值时自动微调参数重试（如降低 `emo_alpha` / 切换更稳的 `temperature`），防止情绪指令过强导致变声。
  - [ ] 长文任务记录首段通过音频的声纹与平均基频（F0），后续每段同时与**参考音频**和**首段音频**比对，防止跨段音色/语调渐漂。
  - [ ] 在 `tts_job_segments` 账本与前端 `TtsJobsCard` 展示每段 `textSimilarity` 与 `speakerSimilarity`。
- **验收**：用错音色样本负例测试能稳定拦截并触发重试；同音色正例测试稳定通过，账本可见数值。

#### P1-4 IndexTTS2：升级 ASR 内容校验（提阈值、实体必匹配、常驻化）
- **问题定位**：`apps/server/src/tts/tts-verify.ts` 默认 `INDEXTTS2_VERIFY_MIN_SIMILARITY=0.58` 过松；`transcribeWithPython()` 每段每次重试都冷启 Python 子进程加载 Whisper 模型。
- **任务**：
  - [ ] 增加**关键实体必匹配**检查：正则抽取预期文本中的数字、年份、百分比、金额、英文缩写与自定义专有名词，转写结果出现漏读或数值差异时直接判失败。
  - [ ] 建立**预期文本归一化等价表**（对齐 `applyPronunciationMap()`，如 `A I G C` ↔ `AIGC`、`大语言模型` ↔ `LLM`），降低误杀后再将默认相似度阈值从 `0.58` 提升至 `0.80~0.85`（或引入中文 CER 字错率 ≤ 0.12）。
  - [ ] 失败重试策略优化：若连续 2 次因同一位置出错，将该段按标点再拆小重合成，避免盲目原样重试。
  - [ ] 性能改造：将 `mlx_whisper` 校验改为常驻服务（挂到 `serve.py` 独立 `/verify` 或本地常驻 Python worker），避免冷启加载模型；顺便支持返回句/词级时间戳供字幕对齐与 PPT/口播切片复用。
  - [ ] 参考音频准入体检：在 `serve.py` 加载或切换参考 wav 时校验时长（推荐 5–10s）、单声道、静音占比、削波与底噪（SNR），不达标给出明确警告。
- **验收**：故意把数字/关键缩写读错的测试音频会被稳定拦截；长文 10 段连续复验不再重复冷加载 Whisper，单段复验耗时显著下降。

#### P1-5 爆款复刻：补齐多模态拆解（音频转写 + 视觉联系表）与对照评分
- **问题定位**：`apps/server/src/reference/reference.service.ts` 在传入 `videoPath` 时仅获取 `ffprobe` 时长与 `gt(scene,0.3)` 切点；无台词转写、无画面抽帧、无音频节奏分析。
- **任务**：
  - [ ] 拆解管道新增**音频分析**（可复用 P1-4 的常驻 `mlx_whisper`）：提取带时间戳转写、前 3 秒钩子原句、每拍语速（字/秒）、停顿分布及响度/BGM 情绪线索。
  - [ ] 拆解管道新增**视觉分析**：按切点（每拍取中点帧，长拍取首/尾）生成联系表（复用 `look.service.ts` 的 `buildContactSheet`），交给多模态 LLM 识别真实景别、运镜方向、主体数量、构图、字幕/花字位置与口播/B-roll 形态。
  - [ ] 将「切点时间 + 转写 + 视觉标签」一并喂给爆款拆解 LLM，提高 `hook`/`rhythm`/`cameraMoves`/`retentionTricks`/`replicationFormula` 准确度；并把提取到的 `transcript` 与联系表路径存库供预览。
  - [ ] 新增**复刻对齐评分** `computeRemixFidelity(analysis, remixPlan)`：检查拍数误差、各拍时长占比偏差（建议 ≤ 20%）、前 3 秒钩子信息密度、张力曲线峰值位置与 CTA 位置。
  - [ ] 升级 `apps/web/src/components/editor/ai-studio/ReferenceLibraryPanel.tsx`：展示「原片拍 ↔ 复刻镜」左右对照表与对齐评分，支持逐拍微调/锁定后再排队成片。
- **验收**：仅传一个本地 `videoPath`（不手贴文案）即可产出含真实台词、景别与钩子类型的拆解报告；复刻计划生成后显示对齐分与偏差拍点。

---

### P2 — 重型能力补完（需用户确认模型/依赖安装）

#### P2-1 接入真实口型驱动工作流（替换占位 `lipsync.json`）
- **现状**：`apps/server/comfy-workflows/lipsync.json` 仍包含 `TODO_MuseTalk_Or_LipSync_Node`，`POST /api/videogen/lipsync` 返回 409。
- **前置确认**：安装 MuseTalk / LatentSync / MuseTalk-MLX 节点与权重涉及数 GB 下载，**执行前须先向用户确认**并走白名单工具（`comfy_auto_install_deps` / `bootstrap.mjs --yes`）。
- **任务**：
  - [ ] 在 M6 本地打通 1 套真实口型引擎（优先按 [local-stack.md](./local-stack.md) 路线 A 的 ComfyUI MuseTalk/LatentSync 节点，导出 API 格式替换 `lipsync.json` 并保留 `__IMAGE__`/`__AUDIO__`/`__FPS__` token）。
  - [ ] 确保驱动音频流程为：**干声 TTS（通过 P1-3/P1-4 校验，不含 BGM）→ 口型渲染 → 回混配音与 BGM**，避免 BGM 干扰嘴型特征。
  - [ ] 先产出 **30 秒口播样片**验收（`durationDriftSec ≤ 1s`、无黑帧/长冻帧、肉眼口型同步自然），再放开长片任务。
- **验收**：`GET /api/videogen/comfyui/environment` 返回 `lipSyncReady=true`；`POST /api/videogen/lipsync` 30s 样片成功产出且无 409。

#### P2-2 升级口型与数字人身份量化质检（`probeLipSyncQuality`）
- **问题定位**：`apps/server/src/videogen/videogen.module.ts`（约 L637-L667）目前只测 `durationDriftSec`、`freezeRatio`、`blackRatio`。
- **任务**：
  - [ ] 增加**口型—音频同步检测**：优先集成 SyncNet（LSE-D / LSE-C），或先用轻量版 MediaPipe 唇部开合高度曲线 vs 音频 RMS 包络互相关计算偏移延迟（门槛建议 `|offset| ≤ 100ms`）与静音段闭口率。
  - [ ] 增加**唇周清晰度与抖动检测**：裁嘴部 ROI 计算帧间拉普拉斯方差（防糊嘴）与边界闪烁。
  - [ ] 增加**人脸 ID 一致性检测**（与 P1-2 共用）：每镜抽帧与参考人脸做 ArcFace/InsightFace 余弦相似度（建议门槛 `≥ 0.60`），并检测头部大角度偏转（侧脸 >30° 时告警易崩嘴）。
  - [ ] 在数字人成片卡片上回显上述指标与异常时间段。
- **验收**：人为构造“音频平移 500ms”和“更换他人脸”两个负例，质检能准确拦截并标出原因。

#### P2-3 数字人内容分轨编排（A-roll 口播 + B-roll / PPT）
- **目标**：解决“同一个口型视频硬演复杂剧情导致口型、动作、场景三崩”的问题。
- **任务**：
  - [ ] 在脚本/分镜阶段增加镜头类型标记 `shotRole: "aroll" | "broll" | "pip"`：
    - `aroll`：固定正脸机位、稳定光照的真口型数字人（用于钩子、核心观点、金句、CTA）；
    - `broll`：纯视觉场景画面 + 数字人干声旁白（用于案例、环境、动作展示）；
    - `pip`：PPT/数据画面 + 角落数字人小窗（复用现有 `/api/videogen/ppt` 的 `presenter` 逻辑）。
  - [ ] 建立**一人一档案**（正脸参考图 + 固定 `seed` + 固定 `voiceId` + 外观圣经 + 默认情绪基线），在任务创建时一键锁定。
  - [ ] 情绪联动：分镜中的 `emotion` 标签同时传入 TTS（`emo_vector`）与数字人表情/动作提示词，避免文案情绪与面部表情割裂。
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
