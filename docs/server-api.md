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
| POST | /api/agent/stream | SSE chat; body {sessionId?, message, model?, history?}; events = AgentEvent |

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

## Agent tools (server-side; registered by owning module's onModuleInit)

| Tool | Owner module | Args | Returns |
|---|---|---|---|
| propose_videogen_plan | videogen | {brief, sceneCount, aspectRatio?, styleHint?, language?} | VideogenPlan (characters + prompt packs filled) |
| adapt_article_to_video | videogen | {article, title?, targetDurationSec?, sceneCount?, aspectRatio?, styleHint?, language?} | {script, plan} |
| create_videogen_job | videogen | {plan, adapterId?} | VideogenJobDTO |
| get_videogen_job | videogen | {jobId} | VideogenJobDTO |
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
| POST | /api/videogen/plans | {brief, sceneCount?, aspectRatio?, styleHint?} → VideogenPlan via LLM (+ prompt director) |
| POST | /api/videogen/scripts | {article, title?, targetDurationSec?, sceneCount?, aspectRatio?, styleHint?, language?} → {script, plan} |
| GET | /api/videogen/jobs | Job list (DTO in plugin-sdk/videogen.ts) |
| GET | /api/videogen/jobs/:id | Job detail |
| GET | /api/videogen/jobs/:id/assets | {characters:[{id,name,appearance,anchorUrl?}], stills:[{sceneIndex,url}], lastFrames:[{sceneIndex,url}]} |
| POST | /api/videogen/jobs | {plan, adapterId?} → create + queue |
| POST | /api/videogen/jobs/:id/run | Execute pipeline now |
| POST | /api/videogen/jobs/run/:id | Legacy alias of the line above |
| GET | /api/videogen/jobs/:id/events | SSE progress events |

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

## TTS (配音)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/tts/adapters | Registered adapters `[{id,label}]` |
| GET | /api/tts/voices | Voices grouped by adapter |
| POST | /api/tts/synthesize | {text, voiceId?, adapterId?, speed?, emotion?, styleDegree?, promptWav?} → {audioPath, url, durationSec, voiceId} |
| POST | /api/tts/speak | {text? or markdown?, voiceId?, speed?, bgmMood?, bgmVolume?, format?} → {audioPath, url, durationSec, voiceId, text, chars} |
| POST | /api/tts/script | {markdown, minChars?, style?, concurrency?} → {script, chars, minChars, meetsMinimum, sections, expansionPasses, warning?} |
| POST | /api/tts/jobs | {text or markdown, voiceId?, speed?, format?} → {id, chars}; long synthesis runs in the background |
| GET | /api/tts/jobs/:id | {id, status, chars, elapsedSec, durationSec, url, error} |

`emotion` is a style hint (e.g. neutral / calm / gentle / serious / friendly) or a free-form Chinese instruction (≤40 chars) for indexTTS2.
`promptWav` optionally supplies a reference sample for zero-shot voice cloning.
Adapters: `indextts2` (default, local) and `mock` (safety fallback). Passing `adapterId` selects one explicitly; otherwise the default is `indextts2` with mock fallback.

`/tts/script` rewrites a Markdown document into a spoken script with the server-side LLM pool. Sections are rewritten in parallel, then expanded until `minChars` (default 25000) is reached.

Long scripts are split into sentence-aligned chunks before synthesis; chunks are content-cached and concatenated (`INDEXTTS2_CHUNK_CHARS`, `INDEXTTS2_CONCURRENCY`, `INDEXTTS2_RETRY`, `INDEXTTS2_CACHE`, `INDEXTTS2_CACHE_MAX`, `INDEXTTS2_CACHE_MAX_MB`). Use `/tts/jobs` for 25k-character scripts: one HTTP request can run for hours on CPU, while jobs survive page navigation and are polled by id.

## Render queue (FFmpeg)

| Method | Path | Purpose |
|---|---|---|
| GET | /api/render/jobs | list |
| GET | /api/render/jobs/:id | detail |
| GET | /api/render/jobs/:id/events | SSE: job row on every change, closes on done/failed/cancelled |
| POST | /api/render/transcode | {uploadId, crfLevel?, preset?, scaleWidth?, fps?} |
| POST | /api/render/assemble | {segments, audioTracks?, subtitles?, width, height, fps, outputFormat} (AssemblyRequest) |
| POST | /api/render/jobs/:id/cancel | cancel |

Jobs output to DATA_DIR/jobs/<id>.mp4, served at `/api/files/jobs/<id>.mp4`.
Concurrency is capped by `OPENREEL_RENDER_CONCURRENCY` (default 1). Subtitle burning probes the
configured FFmpeg: `drawtext` when libfreetype exists, otherwise a generated ASS file through libass,
otherwise captions are skipped and the render still succeeds. `FFMPEG_DRAWTEXT_FONT` overrides the
caption font (default `PingFang SC` on macOS, `sans` elsewhere).

## Uploads & files

| Method | Path | Purpose |
|---|---|---|
| POST | /api/uploads | multipart `file` (+ optional `kind`, `filename`) → {id, filename, path, byteSize, kind, url} |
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
`publish-bilibili`, `publish-douyin`, `publish-xiaohongshu`. Auth kinds: oauth2 (youtube/tiktok/douyin),
api/oauth1 (x), cookie (xhs), oauth2+appkey (bilibili). Credentials from Plugin Center UI or env fallback
`OPENREEL_PLUGIN_<ID>_<KEY>`.

## Plugins

| Method | Path | Purpose |
|---|---|---|
| GET | /api/plugins | installed list (manifest + enabled) |
| POST | /api/plugins/reload | re-read `OPENREEL_PLUGIN_DIR` from disk (after install/edit) |
| POST | /api/plugins/:id/enable | enable |
| POST | /api/plugins/:id/disable | disable |
| PUT | /api/plugins/:id/credentials | settings form save |

Connector credentials and tokens persisted by `ctx.store` live in `plugin_state.credentials` and are
encrypted at rest with `OPENREEL_SECRET` (AES-256-GCM, `config/secret-box.ts`). Plaintext rows from
older versions stay readable and are re-encrypted on the next save. Changing `OPENREEL_SECRET`
invalidates stored credentials: re-enter them in Plugin Center (or via
`OPENREEL_PLUGIN_<ID>_<KEY>` env fallback). `OPENREEL_DISABLE_PUBLISH=1` rejects all publish calls.

## Health

| Method | Path | Purpose |
|---|---|---|
| GET | /api/health | `{ok, app, ffmpeg, db, dataDir, pluginDir, llm:{baseUrl,model,keyConfigured}}` |

`ffmpeg` is a real `-version` probe, `db` a `SELECT 1`, so this doubles as the server readiness check
used by the AI Studio panel.

## Projects

CRUD at /api/projects (list/get/post/put/delete). OpenReel project JSON from the web editor can be saved here for server-side pipelines.
