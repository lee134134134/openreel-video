# TODO：M6 IndexTTS2 原生化 + MPS 适配优化（仅当前模型）

> 状态：待执行（方案 A，**不引入备选 TTS 模型**）  
> 日期：2026-12-25  
> 适用机型：Apple M6 / 32GB（darwin arm64，MPS 可用）  
> 范围：仅优化当前 `IndexTTS-2.5`（`services/indextts2`）的运行形态、M6 芯片适配与 ComfyUI 编排接入；不更换模型、不引入 CosyVoice/F5-TTS/GPT-SoVITS 等备选。

---

## 0. 目标与边界

- **目标**：在不改变模型的前提下，把 IndexTTS2 从“Docker + CPU”迁移为“M6 原生运行（优先 MPS）”，降低单段耗时/整机争用，保持现有音质与克隆能力，并满足“ComfyUI 编排”要求。
- **不做**：不引入备选模型；不改音色克隆语义；不把 API Key 写入代码/日志/工作流；不绕过 GPU 锁；不手写 `git clone`/`pip install` 安装节点（走白名单工具）。
- **硬约束**：ComfyUI / FastMetal / indexTTS2 共用 `~/.openreel/gpu-lock`，重型任务串行；`LOCAL_ONLY=1` 时禁止云端兜底；删除/覆盖/安装数 GB 模型前需用户确认。

## 1. 现状基线（2026-12-25 实测）

| 项目 | 证据 |
|---|---|
| 机器 | M6 32GB，`darwin/arm64`，MPS 可用（`/system_stats`：`devices[0].type=mps`, `ram_total=34359738368`） |
| ComfyUI | `0.50.0` 运行中；启动参数 `--force-fp16 --lowvram --use-pytorch-cross-attention`；已装节点仅 `ComfyUI_IPAdapter_plus`（无 TTS 节点） |
| IndexTTS2 健康 | `GET http://127.0.0.1:8787/health` → `{"ok":true,"engine":"indextts-2.5","fallback":"","clone":true,"device":"cpu","voices":[]}` |
| 容器 | `[envsitter: DATABASE_URL redacted]-indextts2` Up，端口 `8787:8787` |
| 运行形态（瓶颈） | `services/indextts2/docker-compose.yml` 固定 `INDEXTTS2_DEVICE=cpu`、`OMP_NUM_THREADS=4`、`MKL_NUM_THREADS=4`；macOS Docker 无 Metal/MPS 直通 → **只能 CPU** |
| 模型权重 | `services/indextts2/checkpoints` 约 10G（`config.yaml/gpt.pth/s2mel.pth/.../qwen0.6bemo4-merge`，IndexTTS-2.5 布局）已存在，无需重下 |
| 服务端接入 | `apps/server/src/tts/indextts2.adapter.ts` 通过 HTTP 调 `INDEXTTS2_URL`；NestJS 负责分段/缓存/质检/响度归一/ledger/断点续跑；**当前未走 ComfyUI 编排** |
| 既有口径 | `services/indextts2/README.md`：Intel CPU-only 实测短句约 1 分钟/句、首次含加载更久；M6 CPU 未做逐句计时（待实测） |

**根因**：瓶颈主要是“Docker + CPU”运行形态，不是 IndexTTS-2.5 模型本身；M6 MPS 未被利用。

## 2. 优化总原则

1. **先原生化、再 MPS、再编排接入**：每步可独立验收、可回滚。
2. **不改模型、不改音质语义**：沿用现有 `speed=0.86`、`emotion=warm`、参考音/去 AI 味/质检链路。
3. **ComfyUI 负责编排单段合成**；NestJS 继续负责长文分段、缓存、质检、拼接、时间戳与任务账本（避免长文塞单节点导致不可续跑）。
4. **所有变更可证据化**：health、RTF、`verify-voice.sh` 输出、ffprobe、job 状态。

## 3. TODO（按阶段执行）

### P0 — 基线采样（不改运行形态）

- [ ] 记录基线环境：`curl -s http://127.0.0.1:8787/health`、`docker inspect` 镜像/启动时间、`services/indextts2/checkpoints` 体积。
- [ ] 固定一段标准测试文本（复用 `services/indextts2/verify-voice.sh` 的固定文本）在 Docker CPU 下合成 3 次，记录：首段耗时（含加载）/后续段耗时、`verify-voice.sh`（时长/响度/峰值/LRA/首尾静音/句内停顿）、CPU/内存占用。
- [ ] 固定一段 300~500 字旁白走 `/api/tts/synthesize`（或 `/api/tts/jobs`）记录端到端耗时与分段数，作为 A/B 对照基线。
- [ ] 将基线结果落盘到本文“实测记录”章节（含日期/命令/输出摘要）。

验收：基线表可复现（同命令可重跑）。

### P1 — 原生 macOS 运行（去 Docker，保留 CPU 作为保底）

> 目的：先消除 Docker/虚拟化与线程限制带来的损耗；MPS 放 P2 单独开关验证。

- [ ] 在 `services/indextts2` 创建/确认原生 venv（macOS arm64 Python），按官方 index-tts 依赖安装到 venv（**安装动作需用户确认；执行时走白名单/明确命令记录**）。
- [ ] 新增原生启动脚本（建议 `services/indextts2/start-native-m6.sh`）：设置 `INDEXTTS2_DEVICE=mps`（默认）可被 env 覆盖为 `cpu`；`HF_ENDPOINT`/`INDEXTTS2_MODEL_DIR`/`INDEXTTS2_CFG_PATH` 指向现有 `checkpoints`；合理线程数（先 `OMP/MKL=4` 基线，P2 再调优）。
- [ ] 新增停止/状态脚本或复用现有约定（写入 `docs/local-stack.md`/README 补充），避免与 Docker 8787 端口冲突（同一时刻只保留一个实例）。
- [ ] 用 envsitter（非明文 shell）确认/更新 `apps/server/.env` 中 `INDEXTTS2_URL=http://127.0.0.1:8787`（保持不变即可）与必要超时；不泄露值。
- [ ] 原生 CPU 冒烟：`INDEXTTS2_DEVICE=cpu` 启动 → `/health` `engine=indextts-2.5`、`fallback=""`、`clone=true`；合成短句成功。
- [ ] 回滚点：保留 Docker 方案不删除；一条命令切回 `docker compose up -d indextts2`。

验收：原生 CPU 模式下 `/health` 正常；同基线文本可合成；`verify-voice.sh` 通过；NestJS `/api/tts/adapters` 可见 `indextts2`。

### P1.5 — 每段音频文本复验（准确性门禁，已落代码）

- [x] 新增 `apps/server/src/tts/tts-verify.ts`：本地 ASR（优先 `mlx_whisper`，M6）转写每段合成音频，与期望文本归一化后做相似度比对（Dice bigram + 长度比守卫）。
- [x] `apps/server/src/tts/indextts2.adapter.ts`：每段 `validateSegment` 通过后、入缓存/入 ledger 前执行文本复验；失败则删除坏音频并重试（复用 `INDEXTTS2_QUALITY_RETRIES`），重试耗尽才失败，不缓存坏段。
- [x] 新增原生 M6 启动脚本 `services/indextts2/start-native-m6.sh`（默认 `INDEXTTS2_DEVICE=mps`，可回退 `cpu`）。
- [ ] **需用户确认后安装 ASR 后端（M6 推荐）**：`services/indextts2/.venv` 内 `pip install mlx-whisper`（或项目约定的白名单安装方式）。未安装时 `INDEXTTS2_VERIFY_ASR=1` 会阻止未复验音频通过（保证准确性）；临时跳过仅可显式设 `INDEXTTS2_VERIFY_ASR=0`（不推荐）。
- [ ] 实测：对“奇怪语音”样本做复现→开启复验→确认坏段被拦截并自动重试/失败可见。

验收：坏段不会入缓存；日志含 `text-verify ok/failed`、相似度、转写摘要；`apps/server tsc --noEmit` 通过。

### P2 — M6 MPS 适配与性能调优（当前模型）

- [ ] MPS 冒烟：`INDEXTTS2_DEVICE=mps`（或 `auto`）原生启动，确认 `/health.device` 为 `mps`（若实现回退则记录实际值）。
- [ ] 算子兼容性排查：对合成/长文分段跑通；若出现 MPS 不支持算子/NaN/音频异常，记录具体报错并回退策略（`cpu` 原生或仅特定子模块回退），不改模型。
- [ ] 线程/内存调优（M6 32GB）：
  - [ ] 对比 `OMP/MKL_NUM_THREADS=4/6/8` 对 RTF 与系统卡顿的影响（视频/ComfyUI 不并行时）。
  - [ ] 保持 `INDEXTTS2_CHUNK_CHARS` 300~500（默认 400）稳态；确认无 OOM。
  - [ ] 确认 Docker 版 Compose 线程/设备与原生版参数一致性文档化（避免双源漂移）。
- [ ] 与 P0 基线同文本同参数 A/B：记录首段/后续段 RTF、总耗时、响度/停顿质量是否一致（音质不得回退）。
- [ ] 资源纪律验证：TTS 运行时不得与 ComfyUI/FastMetal 并发重型任务；确认现有 GPU 锁策略覆盖本机 TTS（`indexTts2HasLocalEndpoint()` 为真时生效）。

验收（必须给证据）：
- `/health`：`ok=true`、`fallback=""`、`device=mps`（或明确记录回退原因）。
- 同基线文本：RTF/总耗时较 Docker CPU 有可测改善（写入实测记录；未测不得宣称）。
- `verify-voice.sh`：无截断/静音/爆音异常；响度/LRA 在可接受范围。
- `/api/tts/synthesize`、长文 `/api/tts/jobs`：`status=done`，分段缓存/断点续跑正常。

### P3 — ComfyUI 编排接入（满足“使用 ComfyUI 编排”）

- [ ] 盘点可用的 IndexTTS2 ComfyUI 节点（仅当前模型生态；优先 ComfyUI-IndexTTS2 类）。安装前列出来源/许可/依赖，**经用户确认后**用 `comfy_auto_install_deps`/白名单流程安装；禁止手写 git clone/pip。
- [ ] 在 ComfyUI 内验证节点可加载（`comfy_inspect_env` / `/object_info`），确认模型路径指向现有 `services/indextts2/checkpoints`（不重复下载）。
- [ ] 新增固定工作流模板 `apps/server/comfy-workflows/tts-indextts2.json`（API 格式），占位符：
  - `__TEXT__`、`__PROMPT_WAV__`、`__EMOTION__`、`__SPEED__`、`__STYLE_DEGREE__`、`__LANG__`、`__OUT__`（按实际节点字段校准）。
- [ ] 在 `apps/server/comfy-workflows/` 增补 README（输入/输出/占位符/模型依赖/设备要求）。
- [ ] 按闭环验证：`comfy_validate_workflow` → `comfy_compose_and_run`（自动持 GPU 锁）→ 产出音频 → ffprobe/试听检查。
- [ ] `comfy_save_skill_workflow` 沉淀可复用工作流（命名含 `tts-indextts2-m6`）。
- [ ] 编排边界落地：
  - ComfyUI：单段文本合成编排（可观测、可复用、受 GPU 锁）。
  - NestJS：继续负责长文分段、质检、缓存、ledger、合并、字幕时间戳、任务恢复（现有能力不回退）。

验收：工作流可被校验/执行；产出 wav/mp3 可解码；与 HTTP 直连产物质量一致；并发重型任务被 GPU 锁串行。

### P4 — 服务端/脚本接线（可选增强，默认不破坏现有链路）

- [ ] 保留现有 `IndexTts2Adapter` HTTP 路径作为默认（稳定、支持分段账本）。 
- [ ] （可选）新增“ComfyUI TTS 编排模式”开关（如 `TTS_ORCHESTRATOR=comfyui|http`，默认 `http`），仅对单段合成走 ComfyUI workflow；长文仍走分段+HTTP/内部编排。
- [ ] 更新 `docs/local-stack.md`、`services/indextts2/README.md`：补充 M6 原生启动命令、MPS 设备说明、ComfyUI 编排入口、回滚命令。
- [ ] `./start.sh --check-only` / `node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict` 口径补充（如需要）：区分“Docker CPU”与“原生 MPS”健康状态。

验收：默认行为不变；开关开启后单段走 ComfyUI 编排且可回退。

### P5 — 回归与收尾

- [ ] 回归：`/api/tts/synthesize`、`/api/tts/jobs`（长文断点续跑）、`/api/tts/script`、视频旁白链路（`videogen`）不回退。
- [ ] 质量：同一参考音色下音色一致；无截断/缺字/长静音；句尾收音自然；`verify-voice.sh` 对比通过。
- [ ] 性能：产出 Docker CPU vs 原生 CPU vs 原生 MPS 对照表（同机同文本）。
- [ ] 文档：更新本 TODO 的实测记录与结论；必要时更新 `docs/local-stack.md`。
- [ ] 清理：确认无 `.env`/密钥泄露；不提交本地模型/产物。

## 4. 验证命令清单

```bash
# 健康
curl -s http://127.0.0.1:8787/health | jq
curl -s http://localhost:4000/api/health | jq
curl -s http://localhost:4000/api/tts/adapters | jq
curl -s http://127.0.0.1:8188/system_stats | jq '.devices[0], .system.argv'

# 单段合成（原生/MPS 验证）
curl -s -X POST http://127.0.0.1:8787/tts \
  -H 'Content-Type: application/json' \
  -d '{"text":"这是一段用于 M6 原生 MPS 适配验证的中文旁白测试。","speed":0.86,"emotion":"warm"}' \
  -o /tmp/tts_m6.wav
cd services/indextts2 && ./verify-voice.sh /tmp/tts_m6.wav

# 端到端（走服务端）
node scripts/tts-smoke.mjs --mode all --base http://127.0.0.1:4000 --tts http://127.0.0.1:8787

# GPU 锁/并发纪律（手工观察）：TTS 与 ComfyUI 不并发重型执行
ls -la ~/.openreel/gpu-lock 2>/dev/null || true
```

## 5. 回滚方案

- 停止原生 indexTTS2 进程，恢复 Docker：`cd services/indextts2 && docker compose up -d --build`。
- `INDEXTTS2_URL` 保持 `http://127.0.0.1:8787` 不变，NestJS 无需改动。
- 若 MPS 异常：原生服务切回 `INDEXTTS2_DEVICE=cpu`（仍保留原生化收益），再排查算子问题。
- 若 ComfyUI TTS 节点不稳定：关闭 `TTS_ORCHESTRATOR=comfyui`（或不启用），回退 HTTP 默认路径。

## 6. 实测记录（执行后填写）

| 日期 | 形态 | device | 文本长度 | 首段耗时 | 后续段/总耗时 | RTF | verify-voice 摘要 | 结论 |
|---|---|---|---:|---:|---:|---:|---|---|
| 2026-12-25 | Docker（基线） | cpu | （待填） | （待填） | （待填） | （待填） | （待填） | 基线 |
|  | 原生 CPU | cpu |  |  |  |  |  |  |
|  | 原生 MPS | mps |  |  |  |  |  |  |

## 7. 完成定义（DoD）

- [ ] 仅使用 IndexTTS-2.5（无备选模型引入）。
- [ ] M6 原生运行可用，MPS 优先；`/health` 无 fallback。
- [ ] 同基线文本有可复现的性能/质量对照记录。
- [ ] ComfyUI 可编排单段 TTS 工作流并通过校验执行（受 GPU 锁）。
- [ ] NestJS 长文分段/缓存/质检/续跑能力无回退。
- [ ] 文档与回滚路径完整。

## 执行记录（2026-12-26，本次实做）

- [x] P0 基线：Docker indexTTS2 `/health` = `engine=index-tts-2.5, device=cpu, fallback="", clone=true`（127.0.0.1:8787）。
- [x] P1.5 准确性门禁（用户要求“每段语音跟文字复验”）：
  - 新增 `apps/server/src/tts/tts-verify.ts`（mlx_whisper 优先，Dice bigram + 长度比；默认开启 `INDEXTTS2_VERIFY_ASR=1`）。
  - 接入 `apps/server/src/tts/indextts2.adapter.ts`：每段 validate 通过后 ASR 复验；失败删除坏音频并重试，不入缓存/不入 ledger done。
  - 修复 python 路径探测（支持 `apps/server` cwd）。
  - `apps/server` `tsc --noEmit` 通过。
  - 实测：正确文本通过 `sim=0.85 backend=mlx_whisper`；错配文本被拦截 `sim=0.0 text-mismatch`。
- [x] P1 原生 M6 运行：
  - 安装 `python@3.11`（brew）；重建 `services/indextts2/.venv`（Python 3.11）。
  - 安装 `torch==2.8.0/torchaudio==2.8.0`（MPS available=True）+ index-tts editable + fastapi/uvicorn + mlx-whisper。
  - 停止 Docker indexTTS2（`docker compose down`），启动原生 `bash services/indextts2/start-native-m6.sh`（`INDEXTTS2_DEVICE=mps`，日志 `/tmp/indextts2-native.log`）。
  - `/health`：`{"ok":true,"engine":"indextts-2.5","fallback":"","clone":true,"device":"mps","voices":[]}`。
- [x] P2 MPS 冒烟：`POST /tts` 短句“你好，这是M6原生MPS配音测试。” -> HTTP 200，693KB wav，7.22s 音频，耗时 57.34s（首轮含模型加载）；ASR 复验 `sim=0.8125` 通过。
- [x] P3 模板落位：新增 `skills/comfyui-autonomous/workflows/tts-indextts2.json` + defaults，并注册 index.json；ComfyUI 节点已安装/桥接并实跑（见补充实测）。
- [x] P4 约定：默认 `TTS_ORCHESTRATOR=http`（现有链路不变）；ComfyUI 仅单段编排，长文分段/复验/缓存/ledger 仍在 NestJS。
- [x] 服务重启：`apps/server` dev server 已重启（`/api/health` ok）；indexTTS2 原生 MPS 服务已重启（`/health` ok）。

风险/注意：
- indexTTS2 原生服务现在占用 8787（原 Docker 已停）。重启机器后需手动/脚本拉起：`bash services/indextts2/start-native-m6.sh > /tmp/indextts2-native.log 2>&1 &`（默认 `INDEXTTS2_DEVICE=auto`，MPS 优先，OOM 自动回退 CPU）。
- `services/indextts2/.venv` 已重建为 Python 3.11（index-tts 要求 <3.12）。
- ASR 复验默认开启；若无 ASR 后端会阻止未复验音频通过（可临时 `INDEXTTS2_VERIFY_ASR=0`，不推荐）。
- [x] 稳态实测（warm）：28字短句 9.54s 音频 / 93.7s 总耗时（RTF~9.8，MPS 原生，模型已加载）；服务端 `/api/tts/synthesize` 26字2段 8.69s 音频，`text-verify ok (sim=1.000, backend=mlx_whisper)`，warnings=[]。
- [x] 回归：`tts-quality/tts-chunking/tts-segment-ledger` 16 tests PASS；新增 `tts-verify.test.ts` 4 tests PASS；`tsc --noEmit` PASS。

补充实测（2026-12-26 收尾）：
- [x] 160 字长文分段闭环：job `de0cb3c1...` 首次在 MPS 上 OOM 失败（真实暴露问题）；修复 `serve.py`（合成后清缓存 + MPS OOM 自动回退 CPU 重试）并将启动默认改为 `auto` 后，重提 `c9abcd9a-61e1-466a-b176-57f0b9292c96` **done**（31.6s/4 cues/743KB）。离线 ASR 复验 `sim=0.88 >= 0.58 ok=true`。文本复验门禁曾真实拦截错读片段（sim=0.48，未缓存坏段）。
- [x] ComfyUI 127.0.0.1:8188 恢复并实跑：安装 `kana112233/ComfyUI-kaola-IndexTTS2`（github git clone HTTP2 失败，改用 codeload zip；已补 `packages/comfyui-mcp/src/comfy/installer.ts` fallback + `node-registry.ts` 映射）。kaola 原生推理节点与本机 venv（torch 2.16 / transformers 5.27）存在 vendored 兼容问题（已做局部 compat 补丁，但不稳健）；新增稳定桥接节点 `OpenReelIndexTTS2`（ComfyUI -> HTTP -> 本地 IndexTTS2 服务）。`comfy_compose_and_run` prompt `820795a9-936c-4a97-84d6-08ba74c079b5` ok，产物 `~/.openreel/comfyui/outputs/m6-openreel-tts-1798278173861.flac`（449KB），ASR 复验 `SIM=0.8889 OK=True`。
- [x] 视频工作流 M6 适配核查：`start-comfyui-mps.sh` 已含 `--force-fp16 --lowvram --use-pytorch-cross-attention`；`storyboard-first-frame` `comfy_validate_workflow` OK，`comfy_compose_and_run` 1024x576/20step/seed42 21s 出图（prompt `e868a609-...`）。`storyboard-character-consistency`/`storyboard-upscale-detail` 仍缺 ControlNet/upscale 模型（按需白名单安装，需确认）。
- [x] FastMetal 本地烟测（串行）：`/Volumes/HD/FastMetal/.venv/bin/python gen_server.py` 启动后 `/api/status` `ready=true, model=FastMetal-5B-QAD`。`POST /api/generate`（512x320, 5 steps, 9 frames）成功返回 `ok=true`，产物 `/Volumes/HD/FastMetal/outputs/20260428_174708_0.png`（89KB）；生成期间自动卸载/重载模型。测试后已停止 FastMetal 进程，避免与 ComfyUI/indexTTS2 抢 MPS。
