> **状态说明（入口收敛后）**：规范路由为 `POST /api/tts/synthesize`、`POST /api/tts/jobs`、
> `POST /api/videogen/live`、`POST /api/videogen/lipsync`、`POST /api/videogen/ppt`。
> 本文提到的 `/api/tts/voiceover*`、`/api/videogen/voiceover*`、`/api/videogen/voiceover/run`、
> `/api/videogen/voiceover/compose` 已迁入兼容层（`Deprecation`/`Sunset` 响应头，
> `OPENREEL_LEGACY_API=0` 可关闭），新代码不要再使用。

# M6 本地 AI 工厂：文字转语音 & 口播改造清单

> 依据：`docs/M6_Mac本地AI文生视频工厂技术落地方案.md`（v1.2，对齐本仓库）
> 目标：把“文字转语音 / 口播”按 M6 方案落到当前项目（以仓库为唯一事实源，不另起 `factory.py` / `~/AI-Video-Factory/`）。
> 约束：只用 `opencode` 免费模型池；重型任务串行（GPU 锁）；密钥不入库；`LOCAL_ONLY=1` 时禁止云端兜底。

## 0. 现状对照（已在仓库里）

- [x] **TTS 主引擎 indexTTS2**：`apps/server/src/tts/indextts2.adapter.ts`，默认 `http://127.0.0.1:8787`，支持多机回退（`INDEXTTS2_URL` 逗号分隔 + `INDEXTTS2_FALLBACK_URL`）、本机端点识别（避免远程 TTS 误占本机 GPU 锁）。
- [x] **长文分段 + 质检 + 缓存 + 断点续跑**：`tts-chunking.ts` / `tts-quality.ts` / `tts-chunk-cache.ts` / `tts-segment-ledger.ts`；按“文本+音色+情感参数+格式版本”内容哈希命中；失败/睡眠后可续跑。
- [x] **口播稿改写（Markdown→可朗读台词）**：`apps/server/src/tts/oralize.ts` + `POST /api/tts/script`（分段改写、并发、最小字数、技能注入）。
- [x] **TTS 任务 API**：`POST /api/tts/synthesize`（短文直出）、`POST /api/tts/speak`（口播稿/Markdown→语音）、`POST /api/tts/jobs`（长文后台任务，可轮询/重试/取消/分段审计）、`GET /api/tts/jobs/:id/segments`。
- [x] **音色/情绪/参考音频**：`promptWav`、`emotionPromptWav`、`styleDegree`、`INDEXTTS2_VOICE_MAP`、`INDEXTTS2_VOICE_EMOTIONS`、`INDEXTTS2_EMOTION` 已在适配器实现。
- [x] **数字人口播（轻量 plan）**：`apps/server/src/videogen/live.service.ts` + `POST /api/videogen/live`，把脚本+人设+服装+参考脸生成 VideogenPlan（走 I2V/关键帧链路产出演示型口播视频）。
- [x] **口型驱动接口（重型，缺工作流）**：`POST /api/videogen/lipsync` + `comfyui.generateLipSync()`；未配置 `lipsync.json` 时明确报错（不静默降级）。
- [x] **Web 入口**：`TextToSpeechPanel` 已支持“MD→口播稿→语音”两阶段；`tts-store` / `tts-jobs` 已接入。
- [x] **GPU 资源锁**：TTS/ComfyUI/FastMetal 共用 `~/.openreel/gpu-lock`（`GpuResourceLockService`）。

## 1. P0（本轮先落地：配置/契约/可验证）

- [x] P0-1 建立本清单，明确 M6→仓库的 TTS/口播落地边界与验收口径（本文件）。
- [x] P0-2 补齐环境变量示例（`.env.example`、`apps/server/.env.example`）：indexTTS2 多机/音色/情绪/参考音频/分段/质检/缓存/自动续跑/口型工作流等 M6 关键旋钮；与代码实际读取的变量名一致（含 `COMFYUI_LIPSYNC_WORKFLOW`）。
- [x] P0-3 统一 TTS 默认参数与 M6 对齐：代码默认已是 `speed=0.86`、`emotion=warm`；env 示例已显式写明 M6 默认与关键旋钮（`INDEXTTS2_EMO_GAIN`/chunk/cache/resume）。
- [x] P0-4 明确“口播”三种形态的产品契约（文档 + API 语义别名）：
  - A. 口播音频：`/api/tts/script` → `/api/tts/speak|jobs`（已具备；别名：`/api/tts/voiceover`、`/api/tts/voiceover/jobs`）
  - B. 数字人口播视频（轻量）：`/api/videogen/live`（参考脸 + 分镜 I2V，已具备；别名：`/api/videogen/voiceover`）
  - C. 口型同步视频（重型）：`/api/videogen/lipsync`（需 MuseTalk/同类 ComfyUI 工作流，契约见 `lipsync.README.md`）；音频+人像编排：`/api/videogen/voiceover/compose`
- [x] P0-5 为 lipsync 提供“可发现”的工作流契约说明：已新增 `apps/server/comfy-workflows/lipsync.README.md`（输入/输出 token、放置路径、M6 MuseTalk 路线、验收命令）。

## 2. P1（TTS 工程化：按 M6 7.1/13.4 验收）

- [x] P1-1 术语读音表：已在 `apps/server/src/tts/tts-pronunciation.ts` 实现确定性替换（默认覆盖 OPC/FDE/AI Agent/MCP/RAG/LLM/TTS/I2V/T2V/FLF2V/API 等），并接入 `normalizeSpeakText()`；支持 `TTS_PRONUNCIATION_MAP`（JSON 或 `k=v`）覆盖。后续可补项目级 data/ 落盘。
- [x] P1-2 音色资产管理：`INDEXTTS2_VOICE_MAP` 的本地样本目录约定（`services/indextts2/voices/` + README + 容器 `/voices` 挂载）+ 启动自检/health `voices`；后端 `indextts2.adapter.voices()` 返回 `meta.configured/reference/emotion`，Web `VoiceBrowser` 显示“已配置/未配置声纹”，`TextToSpeechPanel` 未配置时给出具体路径提示；实测 `/api/tts/voices` 返回 `configured:true, reference:voice-map`。
- [x] P1-3 多机回退可观测：`/api/tts/jobs/:id` 返回 `attempts`、配置 `endpoints`、实际 `lastEndpoint`/`endpointsHit`（持久化在 job JSON 记录中，前端任务卡片展示）；adapter 记录命中 endpoint 日志。
- [x] P1-4 长文稳定性验收脚本：已提供 `scripts/tts-smoke.mjs`（health/synth/job 三档 smoke；支持 `--base/--tts/--mode`），可作为 M6 TTS 链路快速验收入口。
- [x] P1-5 文本完整性护栏：`POST /api/tts/integrity` 返回 raw/normalize 去重后的 `warnings/issues/chars`；`/tts/synthesize` 与 `/tts/jobs`（含完成后的 `jobView`）返回 `warnings`；`TextToSpeechPanel` 600ms 防抖实时请求并显示 `aria-label="文本完整性提示"` 告警卡。

## 3. P1（口播工程化：按 M6 7.2/13.6 验收）

- [x] P1-1 口播一键编排（服务端）：`POST /api/tts/voiceover`（音频）、`/api/tts/voiceover/jobs`（长文后台 job）、`POST /api/videogen/voiceover`（=live 数字人口播任务）、`POST /api/videogen/voiceover/compose`（音频+人像→lipsync）、`POST /api/videogen/voiceover/run`（服务端一键：text→TTS→可选 lipsync，返回统一产物）；`factory voiceover --server` 单请求，默认 CLI 串联。长文断点续跑走 `/api/tts/jobs`。
- [x] P1-2 lipsync 工作流模板：已提供 `apps/server/comfy-workflows/lipsync.README.md`（契约/验收）+ `lipsync.json.template`（token 占位骨架，明确需替换为真实 MuseTalk/Wav2Lip 节点）；`ComfyUIService.generateLipSync` 报错信息指向契约。仍需在真实 ComfyUI 环境导出可运行的 MuseTalk API 工作流。
- [x] P1-3 MuseTalk 接入说明（M6 指定优先）：已在 `docs/local-stack.md` “口型驱动（MuseTalk）当前状态 → MuseTalk 接入步骤”补充路线 A（ComfyUI 口型节点安装/权重/API 工作流导出/`COMFYUI_LIPSYNC_WORKFLOW` 解锁）与路线 B（MuseTalk-MLX Apple Silicon），明确“先 30 秒样片再长片”及 `durationDriftSec/freezeRatio/blackRatio/warnings` 验收口径；未安装多 GB 权重期间保持 `lipSyncReady=false` + 409 + 前端禁用。
- [x] P1-4 数字人预设与一致性：新增 `apps/server/config/digital-human-presets.json`（5 人设 / 5 服装 / 4 场景 + defaults），`LiveService` 从 JSON 读取（`LIVE_PRESETS_JSON` 可覆盖）并提供 `presets()/persona()/outfitPrompt()/scenePrompt()`；参考脸上传后经 `POST /api/videogen/live/faces`（或 `buildPlan` 自动）按内容 SHA1 落盘到 `<dataDir>/avatars/faces/` + `index.json` 复用，`GET /api/videogen/live/presets` 返回预设+已保存人脸；`LiveStudioPanel` 动态加载预设、场景下拉与“已保存人脸”复用。测试 `live.service.test.ts` 3 tests 通过，server/web typecheck exit 0。
- [x] P1-5 口播质检门禁：`/api/videogen/lipsync` 与 `/api/videogen/voiceover/compose` 已做 ffprobe 时长+ffmpeg freeze/blackdetect 检查，返回 `videoDurationSec/audioDurationSec/durationDriftSec/freezeRatio/blackRatio/warnings`；漂移>1s、静止>20%、黑屏>5% 会给 warning（可用于上层门禁）。

## 4. P2（Web/产品体验）

- [x] P2-1 `TextToSpeechPanel` 增加“口播模式”切换：仅音频 / 音频+BGM（calm/uplifting/cinematic）/ 数字人口播（调用 `POST /api/videogen/live` 创建 live plan 任务）；含情绪预设选择（warm/calm/gentle/serious/friendly）与单测。
- [x] P2-2 展示 TTS job 分段进度、命中缓存段数、实际 endpoint、失败段原因；支持“从失败段重试”。已补：`TtsJobsCard` 拉取 `/tts/jobs/:id/segments` 显示 `分段 x/y · 缓存命中 N 段` 与失败段原因，失败时按钮变为“从失败分段重试”；后端 `POST /tts/jobs/:id/retry` 支持 `{fromPosition|segmentKey}`，清除该段及之后的 chunk cache 并 reset ledger 后从断点重跑（单测覆盖）。
- [x] P2-3 音色管理 UI：`VoiceBrowser` 展示 voiceId/名称与“已配置声纹/未配置声纹”标识（含 reference 来源提示），保留 preview 试听按钮；`TextToSpeechPanel` 展示情绪预设选择与未配置声纹提示卡。
- [x] P2-4 口播稿编辑器体验：保留口播稿长度预设（60s/3min/10min/2.5万字）；新增草稿版本历史（PostgreSQL `tts_script_draft_versions`，保存/口播稿生成时自动快照，`GET /api/tts/script/draft/versions`、`POST /api/tts/script/draft/versions/:id/restore`，编辑弹窗内可查看并恢复历史版本）；数字人口播入口改为 `POST /api/videogen/live` 口播模式。

## 5. P2（与 M6 总链路对齐）

- [x] P2-1 `factory.mjs` 薄封装（仅调 API）：已新增 `scripts/factory.mjs`（`voice`/`avatar`/`lipsync`/`compose`/`voiceover`，支持 `--dry-run/--resume/--file/--out`，调用现有 `/api/tts/voiceover*` 与 `/api/videogen/voiceover|lipsync|voiceover/compose`）；根脚本新增 `pnpm tts:smoke`、`pnpm factory`。
- [x] P2-2 时间线/合成衔接：TTS 产物（wav/mp3 + 时长 + 分段时间戳）可直接写入 render `AssemblyRequest.audioTracks`；核心字幕由旁白分段时间戳生成（不再手工估算）。已落地：`/tts/synthesize` 与 `/tts/jobs` 返回按句/时长对齐的 `cues`；`TextToSpeechPanel` 默认“生成后自动入配音轨并生成时间戳字幕”（`useTtsActions` 调 `refillVoiceoverTrack` + `refillSubtitleTrack`，单测覆盖，可手动关闭）。
- [x] P2-3 文档对齐：已补 `docs/server-api.md`（voiceover 语义路由、run/compose、jobs endpoints 字段）、`docs/local-stack.md`（M6 口播三形态+验收命令）、env 示例与本清单。

## 验收（本专题）

```bash
# 类型检查（改动涉及的包）
pnpm --filter @openreel/server typecheck

# TTS 单测
pnpm --filter @openreel/server exec vitest run \
  src/tts/indextts2.adapter.test.ts \
  src/tts/tts-chunking.test.ts \
  src/tts/tts-quality.test.ts \
  src/tts/tts-segment-ledger.test.ts \
  src/tts/oralize.test.ts \
  src/tts/script-draft.test.ts \
  src/tts/spoken-text.test.ts

# indexTTS2 健康 + API smoke（本地）
node scripts/tts-smoke.mjs --mode health
node scripts/tts-smoke.mjs --mode synth --base http://127.0.0.1:4000
node scripts/tts-smoke.mjs --mode job --base http://127.0.0.1:4000

# 短文直出
curl -sS -X POST http://127.0.0.1:4000/api/tts/synthesize \
  -H 'Content-Type: application/json' \
  -d '{"text":"你好，这是 M6 口播配音验收。","voiceId":"default","speed":0.86,"emotion":"warm"}' | jq

# 长文任务（断点续跑/重试）
curl -sS -X POST http://127.0.0.1:4000/api/tts/jobs \
  -H 'Content-Type: application/json' \
  -d '{"text":"（长文）...","voiceId":"default","speed":0.86,"emotion":"warm","bgmMood":"calm"}' | jq

# lipsync（需先配置 lipsync.json 工作流）
curl -sS -X POST http://127.0.0.1:4000/api/videogen/lipsync \
  -H 'Content-Type: application/json' \
  -d '{"image":"uploads/face.png","audio":"uploads/narration.wav","fps":25}' | jq
```

## 证据记录（执行时填写）

- 执行日期：2026-12-17
- 代码提交：（本地工作区未提交）
- 通过的命令/退出码：
  - `pnpm --filter @openreel/server exec vitest run src/tts/indextts2.adapter.test.ts src/tts/tts-chunking.test.ts src/tts/tts-quality.test.ts src/tts/oralize.test.ts src/tts/script-draft.test.ts src/tts/spoken-text.test.ts` → exit 0（6 files / 57 tests passed）
  - `pnpm --filter @openreel/server typecheck` → exit 0（新增 voiceover 别名路由 + lipsync 报错文案后复验通过）
- 产物路径（音频/视频/SRT/字幕）：本轮为配置/契约/脚本改造，未生成音视频产物（需本机 indexTTS2/ComfyUI 运行后用 `scripts/tts-smoke.mjs` 或 curl 验收）。
- 未通过项与原因：未跑真实 TTS/lipsync 端到端（当前环境未确认 indexTTS2/ComfyUI/MuseTalk 工作流就绪）；lipsync 可执行模板待按实际节点导出。

### 2026-12-25 补充执行记录（P1-3 / P1-4）

- P1-3：`docs/local-stack.md` 已补充 MuseTalk 接入步骤（ComfyUI 节点路线 A / MuseTalk-MLX 路线 B、权重与 API 工作流导出、`COMFYUI_LIPSYNC_WORKFLOW` 解锁、30 秒样片验收口径）；未安装多 GB 模型期间仍保持 `lipSyncReady=false` / 409 / 前端禁用。
- P1-4：新增 `apps/server/config/digital-human-presets.json`；`LiveService` 从 JSON 加载预设（`LIVE_PRESETS_JSON` 可覆盖），新增 `GET /api/videogen/live/presets`、`POST /api/videogen/live/faces`；参考脸按 SHA1 落盘到 `<dataDir>/avatars/faces/` + `index.json` 复用；`LiveStudioPanel` 动态预设、场景下拉、已保存人脸复用。
- 验证：`pnpm -C apps/server exec vitest run src/videogen/live.service.test.ts` → 3 tests passed；`pnpm -C apps/server typecheck`、`pnpm -C apps/web typecheck` exit 0；真实 API：`GET /api/videogen/live/presets` 返回预设，`POST /api/videogen/live/faces` 落盘 `58aa26de6132-m6-face-test.png`，再次查询 `faces=1`。
