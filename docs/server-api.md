# OpenReel Server API — contract for implementation lanes

> Source of truth for the AI-Studio buildout. Frontend (apps/web) and backend
> (apps/server) lanes must conform to these paths and payload shapes.
> Shared DTO types live in `packages/plugin-sdk/src/*`.

## LLM ("opencode2" = OpenCode Zen gateway)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/llm/models | List models from gateway (cache 60s) |
| POST | /api/agent/session | Create a chat session; body {title?} → {id} |
| GET | /api/agent/sessions | List chat sessions |
| GET | /api/agent/session/:id/messages | Message history for one session |
| POST | /api/agent/stream | SSE chat; body {sessionId?, message, model?, history?, skills?, workflow?}; events = AgentEvent。未传 `workflow` 时按 message 识别，路由技能由服务端自动注入 |

Config env: `OPENCODE_BASE_URL`, `OPENCODE_API_KEY`, `OPENCODE_MODEL` (fallback only),
`OPENCODE_TIMEOUT_MS` (default 120000). The second account comes from
`OPENCODE_FALLBACK_BASE_URL`, `OPENCODE_FALLBACK_API_KEY`, `OPENCODE_FALLBACK_MODEL`, or the
OpenCode CLI auth store (`~/.local/share/opencode/auth.json`). At startup both `/models`
endpoints are probed and **every** free model is kept; each account×model pair is one route in a
shared pool used by chat, the agent, videogen planning, article adaptation, prompt direction,
semantic highlights and video self-check.

429/404 cools only that model (`OPENCODE_MODEL_COOLDOWN_MS`, default 60000) and moves to the next
free model on the same account. 401/402/**403** is account-wide (Go without an active subscription
returns `permission_error`): the account cools for `OPENCODE_FAILOVER_RECOVERY_MS` (default 600000)
and the next account takes over, so the 403 is never surfaced. Successful routes stay sticky until
the recovery window expires. `Retry-After` values beyond 5 s are treated as a quota horizon and
fail fast instead of sleeping.

AgentEvent: `{session|status|message|tool_call|tool_result|usage|error}` (see plugin-sdk/src/llm-protocol.ts).

## Skills（OpenCode 项目技能 + AI FDE Hub 工作流路由）

规范源：AI FDE Hub 内容技能 `skills/ai-fde-hub/<NN-name>/SKILL.md`（7 个）+ 原生操作技能
`skills/{editing,subtitle,render,publish,digital-human-real,documentary-real-video}/SKILL.md`（6 个，含上游 MIT 改编的 `digital-human-real` 数字人真人感配方与 `documentary-real-video` 极致纪实感视频提示词）+ `skills/skill-routing.json`（14 个工作流）；
同步目标：`.opencode/skills/<skill-id>/SKILL.md` 与浏览器安全的 `packages/plugin-sdk/src/skill-pack.generated.ts`。
修改后运行 `node scripts/sync-agent-skills.mjs`，提交前用 `node scripts/sync-agent-skills.mjs --check`。

| Method | Path | Purpose |
|---|---|---|
| GET | /api/skills | 读取并校验项目技能：`{ok, source, routingSource, counts, skills[{id,name,description,source,sourceKind,promptChars}], workflows[{id,label,intents,skills,optionalSkills,inputContract,outputContract}], errors, warnings}`；已启用插件声明的 `skills/*/SKILL.md` 也合并入内，条目 `sourceKind: "plugin"`、`source: "plugin:<pluginId>/<path>"`，frontmatter 非法只进 warnings 不中断加载 |
| POST | /api/skills/reload | 清空缓存重新读取 `.opencode/skills`、规范/原生技能目录、插件技能与 `skills/skill-routing.json`，返回同上 |

运行时使用规则（`apps/server/src/llm/workflow-skills.ts`）：

- 路由顺序固定以 `rules.alwaysLoadFirst`（`ai-fde-hub-master`）开头，然后是工作流 `skills`，
  需要技术核验时追加 `optionalSkills`（`technical-validation`，命中代码/API/部署/性能/模型等风险文本时自动加入），
  最后追加调用方传入的 `skills` 并去重。
- 后端自动绑定：`/api/videogen/plans`、`/api/videogen/scripts` → `video-script`；
  `/api/videogen/ppt`、`/api/videogen/live` → `oral-presenter`；`/api/tts/script` → `tts`；
  `/api/reference/analyses|remix/*` → `remix`；`/api/agent/stream` → body.workflow 或按文本识别
  （默认 `video-script`；原生工作流 `editing` / `subtitle` / `render` / `publish` 已纳入自动识别与技能注入）。
- 提示词解析优先级：调用方自定义 `prompt` → 已加载的 `.opencode/skills` 正文 → `skill-pack.generated.ts` 内置回退。
  未知且无提示词的技能 id 记入 `missingSkillIds`，不会伪造加载。`POST /api/agent/stream` 的 skill-aware 工具
  （`propose_videogen_plan` / `adapt_article_to_video` / `revise_videogen_plan` / `analyze_reference` / `remix_reference_plan`）
  会把当前激活技能列表强制注入工具参数，保证分镜/复刻阶段使用同一套技能。

## Agent tools (server-side; registered by owning module's onModuleInit)

| Tool | Owner module | Args | Returns |
|---|---|---|---|
| propose_videogen_plan | videogen | {brief, sceneCount, aspectRatio?, styleHint?, language?} | VideogenPlan (characters + prompt packs filled) |
| adapt_article_to_video | videogen | {article, title?, targetDurationSec?, sceneCount?, aspectRatio?, styleHint?, language?} | {script, plan} |
| create_videogen_job | videogen | {plan, adapterId?} | VideogenJobDTO |
| get_videogen_job | videogen | {jobId} | VideogenJobDTO |
| look_video | videogen | {jobId, count?, times?} | {jobId, look: LookVideoResult}（联系表 + 白闪/重复帧/长静止/黑帧扫描 + EBU R128 响度） |
| probe_comfyui_environment | videogen | {} | ComfyEnvironment（版本/Python/节点/custom_nodes/口型工作流） |
| plan_comfyui_node_install | videogen | {nodeClasses? 或 workflowFile?} | ComfyInstallPlan（dry-run + 确认令牌，不执行安装） |
| search_reference_library | reference | {query?} | ReferenceAnalysis[] |
| analyze_reference | reference | {title?, text?, videoPath?, tags?} | ReferenceAnalysis（已入库） |
| remix_reference_plan | reference | {analysisId, topic, title?, sceneCount?, aspectRatio?} | VideogenPlan（不创建任务） |
| list_projects | projects | {} | ProjectRow[] |
| get_render_job / list_render_jobs | render | {jobId} / {} | RenderJobRow[] |
| list_publish_connectors | publish | {} | PublishConnectorDTO[] |
| publish_video | publish | {connectorId, projectId?, videogenJobId? or uploadId, title, description, tags?, privacy?} | PublishRecord |
| get_publish_status | publish | {recordId} | PublishStatus |

## Videogen (真人视频生成)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/videogen/avatars | Person presets |
| GET | /api/videogen/adapters | Registered videogen adapters (builtin + plugins) |
| GET | /api/videogen/device | 硬件自动路由判定：`{id,label,platform,arch,memoryGb,chip?,route,realVideo,videoEngines,reason}`（Intel → `legacy`；Apple Silicon ≥30GB / M6 32GB → `fastmetal`） |
| POST | /api/videogen/plans | {brief, sceneCount?, aspectRatio?, styleHint?, skills?} → VideogenPlan via LLM (+ prompt director)；自动加载 `video-script` 路由技能 |
| POST | /api/videogen/scripts | {article, title?, targetDurationSec?, narrationChars?, speechRatio?, narrationProfile?, sceneCount?, aspectRatio?, styleHint?, language?, skills?, keyImages?, keyImageMode?} → {script, plan}；自动加载 `video-script` 路由技能。默认旁白配置：`narrationChars=3500`、`speechRatio=0.88`、`narrationProfile="通用解说/图文 · 自然节奏 · 说话占 88%"`（除非显式覆盖）。`keyImageMode`：`auto` / `keyframe`（逐镜关键帧）/ `reference`（通用参考）/ `character`（数字人/主角形象锁）/ `style`（画面风格与精致度锁） |
| POST | /api/videogen/ppt | {markdown, title?, slideCount?, aspectRatio?, voiceId?, language?, skills?, presenter?, createJob?, adapterId?, projectId?} → {deck, plan, warning?}；`createJob=true` 时再返回 `job`。MD → 一屏一观点幻灯片分镜 + 每页口播稿；`presenter`（`{position: "left-top"|"right-top"|"left-bottom"|"right-bottom", faceImage?, label?}`）在每页角落渲染数字人小窗 |
| GET | /api/videogen/jobs | Job list (DTO in plugin-sdk/videogen.ts) |
| GET | /api/videogen/jobs/:id | Job detail |
| GET | /api/videogen/jobs/:id/assets | {characters:[{id,name,appearance,anchorUrl?}], stills:[{sceneIndex,url}], lastFrames:[{sceneIndex,url}]} |
| POST | /api/videogen/jobs | {plan, adapterId?} → create + queue |
| POST | /api/videogen/jobs/:id/run | Execute pipeline now |
| POST | /api/videogen/jobs/:id/upscale | `{loudness?}`（默认 `short-video` = -14 LUFS / -1 dBTP；传 `false` 关闭）。480p 审片 → 720p 发布版：ffmpeg Lanczos 上采样 + libx264/yuv420p + AAC，输出 `<base>-720p.mp4`，返回 `{jobId,url,sourceUrl,resolution,width,height,aspectRatio,durationSec,codec}` |
| POST | /api/videogen/jobs/:id/clips | {count?=2（1–4）, targetDurationSec?=300（15–300，≤5 分钟）, aspectRatio?="9:16", loudness?}（默认 `short-video` 响度标准化；`false` 关闭）→ 从长成片均匀切 5 分钟以内短视频（对齐分镜边界，9:16 居中裁切，源片短于单段时长合并为 1 段），返回 `{jobId,sourceUrl,aspectRatio,targetDurationSec,clips[]}`；供快手/抖音/小红书发布（`POST /api/publish` 可用 `videoPath: clip.url` + `manualConfirm: true` 或转人工确认记录） |
| GET | /api/videogen/jobs/:id/events | SSE progress events |

ComfyUI 环境与受控安装（详见 `comfyui/environment.ts` / `comfyui/installer.ts`）：

| Method | Path | Purpose |
|---|---|---|
| GET | /api/videogen/comfyui/environment | 只读探查：版本、Python、已装节点、custom_nodes、可写性、口型工作流 |
| POST | /api/videogen/comfyui/install/plan | {nodeClasses? 或 workflowFile?} → dry-run 计划 + 一次性确认令牌 |
| POST | /api/videogen/comfyui/install/execute | {planId, confirmationToken} → 安装缺失节点（白名单、日志、健康检查、失败回滚） |
| POST | /api/videogen/lipsync | {image, audio, prompt?, fps?, outputName?} → 口型驱动并混回配音的 MP4（返回时长/漂移/freezeRatio/blackRatio/warnings） |

Pipeline state: draft → queued → running(prepare anchors → per-scene keyframe + video + TTS) →
composing(FFmpeg) → done | failed. Final MP4 at `/api/files/jobs/<id>.mp4`.

`plan.characters` locks recurring identities: `prepare()` generates one anchor portrait per
character, every keyframe reuses it as a reference, and `scene.promptPack` carries the normalized
image/video/negative prompts. The service extracts each clip's last frame
(`clip-<n>-last.png`) and passes it to the next scene as `chainedFirstFrame`; with a ComfyUI
FLF2V workflow the next shot opens on exactly that frame. Without ComfyUI the adapter uses
`IMAGE_BASE_URL` stills plus FFmpeg camera motion; with neither configured the job fails with a
clear setup error instead of falling back to slides. `LOCAL_ONLY=1` disables every cloud
image/video/BGM/TTS path.

## 爆款复刻（原「参考拆解」）

| Method | Path | Purpose |
|---|---|---|
| GET | /api/reference/analyses?q= | 检索爆款复刻库（标题/摘要/标签 LIKE） |
| GET | /api/reference/analyses/:id | 单条爆款复刻拆解详情 |
| POST | /api/reference/analyses | {title?, text?, videoPath?, tags?, skills?} → 拆解钩子/结构/节奏/运镜/声音/留存/CTA/复刻公式并强制入库；自动加载 `remix` 路由技能 |
| DELETE | /api/reference/analyses/:id | 删除爆款复刻拆解 |
| POST | /api/reference/remix/plan | {analysisId, topic, title?, sceneCount?, aspectRatio?, skills?} → 复刻出的 VideogenPlan；自动加载 `remix` 路由技能 |
| POST | /api/reference/remix/jobs | 同上，直接创建并排队 videogen 任务 → {plan, job} |

`POST /analyses` 有视频路径时先用 ffprobe 取时长、ffmpeg 场景检测取切点，再由 LLM 产出
`{summary, hook, pacing, rhythm:[{startSec,durationSec,role,beat,camera,tension}], cameraMoves, retentionTricks, tags, replicationFormula}`；
LLM 不可用或输出非法时降级为确定性拆解。所有 LLM JSON 都经过 `reference.types.ts` 的
归一化与边界校验后才落库。`remix/plan` 保留参考节奏的拍数与情绪递进，替换台词与画面；
无 LLM 时按参考拍生成确定性分镜。

## TTS (配音)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/tts/adapters | Registered adapters `[{id,label}]` |
| GET | /api/tts/voices | Voices grouped by adapter |
| POST | /api/tts/synthesize | {text or markdown, voiceId?, adapterId?, speed?, emotion?, styleDegree?, promptWav?, emotionPromptWav?, audioEnhance?, bgmMood?, bgmVolume?, format?, projectId?} → {audioPath, url, durationSec, voiceId, text, chars, uploadId} |
| POST | /api/tts/script | {markdown, minChars?, style?, concurrency?, skills?} → {script, chars, minChars, meetsMinimum, sections, expansionPasses, warning?}；自动加载 `tts` 路由技能 |
| GET | /api/tts/script/draft?projectId= | saved 口播稿 draft {script, docName, docSource, updatedAt} or null |
| PUT | /api/tts/script/draft | {projectId, script, docName?, docSource?} → upsert the draft in PostgreSQL so a refresh restores it |
| POST | /api/tts/jobs | {text or markdown, voiceId?, speed?, format?, audioEnhance?} → {id, chars}; long synthesis runs in the background |
| GET | /api/tts/jobs/:id | {id, status, chars, elapsedSec, durationSec, url, error, attempts, endpoints} |
| GET | /api/tts/jobs/:id/segments | {summary, segments}: per-segment ledger (status, attempts, duration, loudness, quality issues) persisted in PostgreSQL |
| POST | /api/tts/jobs/:id/cancel | stop a queued/running job (中断); validated segments stay in the PostgreSQL cache |
| POST | /api/tts/jobs/:id/retry | resume a failed/cancelled job from its retained text without re-synthesizing cached segments |

`emotion` is a style hint (e.g. neutral / calm / gentle / serious / friendly) or a free-form Chinese instruction (≤40 chars) for indexTTS2.
`promptWav` optionally supplies a reference sample for zero-shot voice cloning.
Adapters: `indextts2` (default, local) and `mock` (safety fallback). Passing `adapterId` selects one explicitly; otherwise the default is `indextts2` with mock fallback.
`audioEnhance` optionally applies a local FFmpeg cleanup/EQ preset to the final merged audio before `loudnorm` (see the Render section for values).

`/tts/script` rewrites a Markdown document into a spoken script with the server-side LLM pool. Sections are rewritten in parallel, then expanded until `minChars` (default 25000) is reached. The generated script is kept as the output of an `oralize_script` row in `generation_jobs`; the edited/saved 口播稿 is stored per project in `tts_script_drafts` and restored by the panel after a refresh.

Long scripts are split into sentence-aligned chunks before synthesis. Each segment has its edge silence trimmed (configurable threshold), is encoded to MP3, machine-checked (decodes, audible, duration fits its text, edge-silence warning), and only then cached in PostgreSQL; the next segment starts only after the previous one passed. Every segment's lifecycle is also written to the `tts_job_segments` ledger so an interrupted job is auditable and resumable. Validated segments are merged into one MP3 with a final loudness pass plus optional `audioEnhance` filter (`loudnorm=I=-16:TP=-1.5:LRA=11`; `INDEXTTS2_CHUNK_CHARS`, `INDEXTTS2_RETRY`, `INDEXTTS2_CACHE`, `INDEXTTS2_CACHE_MAX`, `INDEXTTS2_CACHE_MAX_MB`, `INDEXTTS2_QUALITY_RETRIES`, `INDEXTTS2_MAX_CHARS_PER_SEC`, `INDEXTTS2_MIN_MEAN_VOLUME_DB`, `INDEXTTS2_TRIM_SILENCE`, `INDEXTTS2_TRIM_SILENCE_DB`, `INDEXTTS2_TRIM_SILENCE_KEEP_MS`). Use `/tts/jobs` for 25k-character scripts: one HTTP request can run for hours on CPU, while jobs survive page navigation and are polled by id.

## Render queue (FFmpeg)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/render/jobs | list |
| GET | /api/render/jobs/:id | detail |
| GET | /api/render/jobs/:id/events | SSE: job row on every change, closes on done/failed/cancelled |
| POST | /api/render/transcode | {uploadId, crfLevel?, preset?, scaleWidth?, fps?, loudness?, audioEnhance?}；`loudness`/`audioEnhance` 见下（单遍 `loudnorm` 在最终编码尾端，后接 `aresample=48000`） |
| POST | /api/render/assemble | {segments, audioTracks?, subtitles?, width, height, fps, outputFormat, loudness?, audioEnhance?} (AssemblyRequest)；`audioEnhance` 与 `loudness` 按顺序施加在最终混音 `[amixout]` 一次（分块渲染仅在 concat 后施加一次） |
| POST | /api/render/look | Look 预检：`{jobId? | videoPath?/videoUrl? | plan? | project?, count?, times?, range?, noSheet?, audioEnhance?}`。`plan`-only 返回结构检查 `{ok,issues,checks}`；`project`-only 返回严格 project-document 校验（JSON path/版本迁移诊断，纯数据无副作用）`{ok,issues,checks,version,migrationsApplied}`；否则返回 `LookVideoResult={ok,durationSec,width,height,fps,hasAudio,sheetPath?,sheetUrl?,frameTimes,frames,issues,checks,loudness?,audio?,generatedAt}`。联系表落在 `DATA_DIR/look/<uuid>/sheet.jpg`，可经 `/api/files/look/<uuid>/sheet.jpg` 访问 |
| POST | /api/render/jobs/:id/cancel | cancel |

`loudness` 取值（`LoudnessSetting`）：`"short-video"`（-14 LUFS / -1 dBTP / LRA 11，默认常用）、`"podcast"`（-16 LUFS / -1 dBTP / LRA 11）、`{targetLufs, truePeakDb, lra?}` 自定义，或 `false` 关闭。实现见 `apps/server/src/render/loudness.util.ts`；目标参数非法时会被忽略（不静默截断）。

`audioEnhance` 取值（`AudioEnhanceSetting`，纯本地 FFmpeg，无模型/云端）：`true` 或 `"voice"`（`highpass=80` + `afftdn nr=12 nf=-35 tn=1` + EQ 220Hz -1.5dB / 3kHz +2.5dB）、`"voice-strong"`（`highpass=90` + `afftdn nr=18 nf=-32` + EQ 220Hz -2dB / 3kHz +3.5dB / 6.5kHz +1.5dB）、`"denoise"`（仅 `afftdn nr=12 nf=-35`），或对象覆盖 `{preset?, noiseReduction?|false, noiseFloorDb?, highpassHz?|false, equalizer?: [{frequency, gainDb, q?}] (≤8)}`；`false`/`"off"`/`"none"` 关闭。范围：`noiseReduction 0.01..97`、`noiseFloorDb -80..-20`、`highpassHz 20..400`、`frequency 20..20000`、`gainDb -18..18`、`q 0.1..10`；非法设置返回 `undefined`（不静默截断）。filter 串在 `loudnorm` 之前施加且只施加一次；实现见 `apps/server/src/render/audio-enhance.util.ts`。

`POST /api/videogen/jobs/:id/eval` 的报告新增 `loudness`（integratedLufs/truePeakDb/LRA 与是否达标）、`audio`（`noiseFloorDb?/rmsLevelDb?/peakLevelDb?/spectrumPath?/spectrumUrl?`，以 `astats` + `showspectrumpic` 生成）与 `look`（`sheetPath?/sheetUrl?/frameTimes/issues/checks`：白闪、重复帧、长静止、黑帧、分镜结构）。Look 的 `audio` 字段同样包含 `noiseFloorDb/rmsLevelDb/peakLevelDb/spectrumPath/spectrumUrl`；传 `audioEnhance` 时额外返回 `enhanced:{preset, filter, noiseFloorDb?, rmsLevelDb?, peakLevelDb?}` 只读预览；有音频时 checks 追加 `audio_signal`。频谱图落在 `look` 输出目录的 `spectrum.png` 或 eval 输出目录的 `audio-spectrum.png`。

Jobs output to DATA_DIR/jobs/<id>.mp4, served at `/api/files/jobs/<id>.mp4`.
Concurrency is capped by `OPENREEL_RENDER_CONCURRENCY` (default 1). Subtitle burning probes the
configured FFmpeg: `drawtext` when libfreetype exists, otherwise a generated ASS file through libass,
otherwise captions are skipped and the render still succeeds. `FFMPEG_DRAWTEXT_FONT` overrides the
caption font (default `PingFang SC` on macOS, `sans` elsewhere).

Chunked resume (assembly / videogen-compose): render inputs are fingerprinted into a stable
`render-chunk-v1` signature (kind + settings + sorted input files `{path,size,mtimeMs,sha256}`).
Completed assembly chunks live in `DATA_DIR/jobs/<id>-chunks/` (`chunk-NNN.<ext>` + atomic
`manifest.json`), each written to `chunk-NNN.<ext>.part.<ext>` and renamed on success; the manifest
records `{signature, chunkSeconds, totalChunks, chunks[]}`. On restart/resume the queue keeps valid
completed chunks when the signature matches (cleaning stray `.part`/obsolete chunks), otherwise the
chunk directory is discarded and all chunks rerun. Segment boundaries are aggregated up to
`OPENREEL_RENDER_CHUNK_SECONDS` (default 10) so a single shot is never split; subtitles are clipped
per chunk, audio tracks are sliced with `seekSec`/`delaySec`, loudness is applied once after the
final concat (`-f concat -safe 0 -i concat.txt -c copy`). Cancellation/failure preserves valid chunks
and removes only the staging output; job `stage` reports `恢复渲染：复用 X/Y 分块` / `分块渲染 n/N 完成`.
`POST /api/render/transcode` remains single-pass (documented: cross-cut loudness/scaling would break
consistency).

## Uploads & files

| Method | Path | Purpose |
|---|---|---|
| POST | /api/uploads | multipart `file` (+ optional `kind`, `filename`) → {id, filename, path, byteSize, kind, url}；缺少 file 返回 400 `missing_file`（P0.7：旧行为曾为 404，已纠正，需关注未知客户端） |
| GET | /api/uploads/check?path=... | 检查 dataDir 内已上传文件是否可访问（仅 `/api/files/<relpath>` 或相对路径）；返回 `{ok,exists,code?,message?,path,byteSize?,ext?}`；不读取任意宿主机路径 |
| GET | /api/files/<relpath-under-dataDir> | stream file (mp4/png/wav/...) |

`/api/files/*` sets `Cross-Origin-Resource-Policy: cross-origin` because the editor page is served
with COEP `require-corp`; removing it makes every cross-origin preview/download fail in the browser.

## Publish (对接第三方平台，LLM 驱动)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/publish/connectors | adapters with live credential status |
| PUT | /api/publish/credentials/:connectorId | save credentials (from Plugin Center) |
| POST | /api/publish/oauth/:connectorId/authorize | → authorize URL |
| GET | /api/publish/oauth/:connectorId/callback | OAuth callback handler |
| POST | /api/publish | {connectorId, title, description, tags?, privacy?, videoPath?, uploadId?} → PublishRecord |
| GET | /api/publish/records | publish history |
| GET | /api/publish/records/:id/status | platform status |

Built-in connectors (as plugins, in `<repo>/plugins/`): `publish-youtube`, `publish-tiktok`, `publish-x`,
`publish-bilibili`, `publish-douyin`, `publish-xiaohongshu`, `publish-kuaishou`, `publish-ximalaya`. Auth kinds: oauth2 (youtube/tiktok/douyin),
api/oauth1 (x), cookie (xhs/kuaishou/ximalaya — cookie 连接器的平台接口路径以 `TODO(platform-verify)` 标注，上线前需真机抓包校准), oauth2+appkey (bilibili).
Credentials from Plugin Center UI or env fallback `OPENREEL_PLUGIN_<ID>_<KEY>`.
`publish-bilibili`/`publish-douyin`/`publish-xiaohongshu`/`publish-kuaishou`/`publish-ximalaya` 发布前要求人工确认（`MANUAL_CONFIRM_CONNECTORS`）。

## Plugins

| Method | Path | Purpose |
|---|---|---|
| GET | /api/plugins | installed list；每项含 `{id,name,version,description,enabled,valid,error?,capabilities,permissions?,categories?,actions?,skills?,mcp?}`（`mcp` 仅读取并展示插件内 `mcp.json` 的 `{path,valid,manifest?,error?}`，不自动连接；`actions` 校验脚本文件存在） |
| POST | /api/plugins/reload | re-read `OPENREEL_PLUGIN_DIR` from disk (after install/edit) |
| POST | /api/plugins/:id/enable | enable（同时把插件技能注册到 skill-loader） |
| POST | /api/plugins/:id/disable | disable（同时移除插件技能） |
| PUT | /api/plugins/:id/credentials | settings form save |

### Plugin manifest v2（向后兼容 `abi` / `capabilities`）

`manifest.json` 在原有字段外支持可选字段（`packages/plugin-sdk/src/manifest.ts` `validateManifest` 校验）：

- `permissions?: string[]`：`net:<host>`、`fs:project`、`fs:scratch`、`env:read`、`publish:write`；未知权限或非法 host 会被拒绝。
- `actions?: Array<{id,title,description?,inputSchema?,effect?:"read"|"write",run:{script?|tool?}}>`：`id` 为 slug 且唯一；`title` 必填；`run` 必须且只能提供 `script`（插件目录内相对路径）或 `tool` 之一。
- `skills?: string[]`：插件内 `skills/<name>/SKILL.md` 相对路径（默认扫描 `skills/*/SKILL.md`）；非法绝对路径/`..` 会被拒绝。
- `mcp?: string`：插件内 `mcp.json` 相对路径；非法路径会被拒绝。
- `categories?: string[]`：用于插件中心分类展示。

旧 manifest 不填新字段仍可加载。8 个内置 `plugins/publish-*` 已补 `permissions` / `categories` / `skills` 与各自
`skills/publish-<id>/SKILL.md`（发布前置条件、参数、人工确认点）。契约测试
`apps/server/src/plugins/publish-contract.test.ts` 用本机 `127.0.0.1` 假平台 HTTP server 验证 OAuth、上传重试、
发布与失败重试用例（不依赖真实密钥）。

Connector credentials and tokens persisted by `ctx.store` live in `plugin_state.credentials` and are
encrypted at rest with `OPENREEL_SECRET` (AES-256-GCM, `config/secret-box.ts`). Plaintext rows from
older versions stay readable and are re-encrypted on the next save. Changing `OPENREEL_SECRET`
invalidates stored credentials: re-enter them in Plugin Center (or via
`OPENREEL_PLUGIN_<ID>_<KEY>` env fallback). `OPENREEL_DISABLE_PUBLISH=1` rejects all publish calls.

## Health

| Method | Path | Purpose |
|---|---|---|
| GET | /api/health | Liveness + dependency readiness/capability matrix |
| GET | /api/health/gpu-lock | GPU lock status (`gpu-resource-lock` protocol) |

`GET /api/health` returns:

- `ok`: **liveness**（进程可响应，兼容旧前端）；不要单独用它判断具体工作流是否可执行。
- `ready`: 核心依赖是否可用（当前由已探测的必需能力决定）。
- `status`: `ready | degraded`（总体状态摘要）。
- `checkedAt`: ISO 时间戳。
- `ffmpeg` / `db`: 真实探测结果（`ffmpeg -version`、`SELECT 1`）。
- `capabilities[]`: `{id, state: ready|degraded|unavailable|unknown, requiredFor[], message?}`。未探测的外部依赖（如 indexTTS2/ComfyUI）返回 `unknown`，不得伪装为 ready。
- `device` / `llm`: 设备路由与 LLM 配置摘要（不含密钥值）。

`device` is the same auto-detected hardware route served by `GET /api/videogen/device`;
`route=legacy` on Intel Mac (no local video diffusion), `route=fastmetal` on Apple Silicon with
≥30GB unified memory (FastMetal T2V first, ComfyUI I2V/FLF2V fallback).
`VIDEOGEN_ROUTE=auto|legacy|comfyui|fastmetal` overrides detection.

## 错误约定（P0.7 渐进收敛）
- 新/改动接口优先返回正确 HTTP 状态（400/404/409/5xx 等），并在错误体中包含机器可读 `code` 与可读 `message`；兼容期可同时保留旧 `error` 字段。
- 全局兜底（`apps/server/src/common/database-exception.filter.ts`）：DB 不可用返回 503 + `code:"database_unavailable"`；Nest `HttpException` 统一补齐 `statusCode/code/message/error`（保留领域原有字段）；其它异常仍走 Nest 默认处理。
- 示例：`{ "statusCode": 404, "code": "not_found", "message": "Project not found", "error": "not_found" }`。
- 不回传密钥、内部堆栈或敏感路径；前端应优先按 HTTP 状态 + `code` 处理，旧 `error` 字符串仅作兼容兜底。

## Tasks (unified query)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/tasks | Cross-domain task list (query-only aggregation) |

Query params: `domain` (`videogen|render|publish|tts`), `status` (`queued|running|succeeded|failed|cancelled`), `projectId`, `limit` (default 50, max 200), `cursor` (ISO `updatedAt` boundary, returns items older than cursor).

Response:

```json
{
  "items": [
    {
      "id": "...",
      "domain": "render",
      "kind": "compose",
      "state": "running",
      "status": "running",
      "sourceStatus": "running",
      "progress": 0.42,
      "stage": "encoding",
      "title": "...",
      "projectId": "...",
      "detailUrl": "/api/render/jobs/...",
      "createdAt": "...",
      "updatedAt": "...",
      "startedAt": "...",
      "finishedAt": null,
      "error": null,
      "availableActions": []
    }
  ],
  "nextCursor": "2026-12-27T00:00:00.000Z"
}
```

Notes:
- This endpoint is a **read/query aggregation**; create/cancel/retry/detail remain on domain APIs.
- `progress` is `number | null`; unknown progress is `null` (never fake 0.5).
- `status` is normalized; `sourceStatus` preserves the domain-native status.
- `availableActions` are best-effort hints from current backend capability, not a guarantee of side effects.
- TTS jobs are included from persisted `tts_jobs` records.

## Projects

CRUD at /api/projects (list/get/post/put/delete). OpenReel project JSON from the web editor can be saved here for server-side pipelines.

Version history:
- `GET /api/projects/:id/versions` → version list (`version, source, createdAt, title`), newest first (max 200 kept; older snapshots are pruned automatically).
- `POST /api/projects/:id/versions/:version/restore` → restore snapshot as latest project data (also records a `restore` version).
- `PUT /api/projects/:id` accepts optional `baseVersion` (number) and `source` (`user|agent|import`); when `baseVersion` is stale, server returns `409 {error:"version_conflict", baseVersion, latestVersion, diff}`. `POST/PUT` rows include the latest `version` number.
- Web `EditingSession` supports `{ baseVersion, serverSync }`: `saveToServer()` wraps the project in a strict v1.2.0 document (`PUT /api/projects/:id`, creating on `not_found`), updates the server version on success, and throws `ProjectVersionConflictError { baseVersion, latestVersion, diff }` on 409. With `serverSync: true`, `commitTransaction` saves before applying locally so a conflict leaves the editor untouched. The History inspector panel (`ProjectVersionPanel`) lists server versions and restores one into the editor.

Project `data` is validated by the shared strict core reader (`packages/core/src/storage/project-document.ts`, version `1.2.0`, backward migrations `1.0.0->1.1.0->1.2.0`): JSON syntax errors include line/column; schema errors include JSON path (`$.project.timeline.tracks[0].clips[0].transform`), duplicate-id / unknown-reference / out-of-range diagnostics. `POST/PUT` reject invalid `data` with `400 {error:"invalid_project_data", errors[], issues[]}`. `GET /api/projects/:id` rejects corrupted stored rows with `422` + same diagnostic shape (so bad data is not silently treated as normal). `list` keeps rows readable but marks invalid rows with `validation:{valid:false,errors,issues}`. `[redacted]-edit` v2 import and project JSON import use the same strict parser/validation helpers.

## Deprecated / compatibility routes

These routes remain reachable for one release cycle so older clients and scripts do not break.
Every response carries `Deprecation: true`, `Sunset: <date>` (override with `OPENREEL_LEGACY_SUNSET`)
and `Link: <successor>; rel="successor-version"`. Set `OPENREEL_LEGACY_API=0` to turn the whole
compatibility layer into 404s. New code must use the canonical route.

| Deprecated | Successor |
|---|---|
| `POST /api/tts/speak` | `POST /api/tts/synthesize` |
| `POST /api/tts/voiceover` | `POST /api/tts/synthesize` |
| `POST /api/tts/voiceover/jobs` | `POST /api/tts/jobs` |
| `POST /api/videogen/voiceover` | `POST /api/videogen/live` |
| `POST /api/videogen/voiceover/run` | `POST /api/tts/synthesize` + `POST /api/videogen/lipsync` |
| `POST /api/videogen/voiceover/compose` | `POST /api/videogen/lipsync` |
| `POST /api/videogen/pipeline` | `POST /api/videogen/scripts` → `POST /api/videogen/jobs` |
| `POST /api/videogen/jobs/run/:id` | `POST /api/videogen/jobs/:id/run` |
| `POST /api/orchestration/plan` | `POST /api/videogen/plans` |
| `POST /api/orchestration/storyboard` | `POST /api/videogen/scripts` |
| `POST /api/orchestration/self-check` | `POST /api/videogen/jobs/:id/eval` |

`/api/videogen/ppt` is the canonical entry for Markdown → slide deck + narration; it returns a
`VideogenPlan` whose scenes map to slides and can create the job in the same request.
