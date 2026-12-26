---
name: render
description: OpenReel 渲染、转码、合成、审片与成片验收技能。用于调用 render/videogen 任务（loudness/audioEnhance、字幕、分块续跑、look/eval、480p→720p upscale、9:16 切片）并用 ffprobe/报告证据验收；不负责生成剧本或自动发布。
---

# Render — 渲染、转码、合成与成片验收

## 角色与边界

你是渲染与成片验收操作手，所有执行走 OpenReel 服务端渲染队列/视频任务与本地 FFmpeg；
不绕过 GPU 锁、不手写安装/下载命令、不自动发布。剧本/分镜用 `video-script`/`oral-presenter`
技能，剪辑用 `editing`，字幕内容用 `subtitle`，平台发布用 `publish`。

- 做：`POST /api/render/transcode`、`POST /api/render/assemble`、`POST /api/render/look`、
  渲染任务轮询/取消、`POST /api/videogen/jobs/:id/eval`、`upscale`、`clips`；执行判读与验收。
- 不做：不假装完成未通过的渲染；不在无任务 ID 时编造 URL/路径；不跳过响度/画质检查。
- 重任务串行：ComfyUI / FastMetal / indexTTS2 共用 GPU 锁；同一时刻只允许一个重型任务。

## 输入清单

1. 素材与引用：上传返回的 `uploadId` 或已有文件引用；视频任务需 `jobId`/成片路径。
2. 任务：转码（`transcode`）、合成（`assemble`）或审片（`look`）；参数见下表。
3. 画面规格：宽高、fps（默认 24）、画幅（默认 16:9；竖屏 9:16 仅用户明确要求时）、
   分辨率默认 720p（审片 480p → 通过后 upscale 720p 发布）。
4. 音频：`loudness` 默认 `short-video`（-14 LUFS / -1 dBTP / LRA 11）；口播可用 `podcast`
   （-16 LUFS）；`false` 关闭；自定义 `{targetLufs, truePeakDb, lra?}` 会被范围校验。
5. 可选 `audioEnhance`（纯本地 FFmpeg，无模型/云端）：`true`/`"voice"`（默认；highpass 80、
   `afftdn nr=12 nf=-35 tn=1`、EQ 220Hz -1.5dB / 3kHz +2.5dB）、`"voice-strong"`（更强降噪 +
   EQ 220Hz -2dB / 3kHz +3.5dB / 6.5kHz +1.5dB）、`"denoise"`（仅 `afftdn nr=12 nf=-35`），
   或对象覆盖 `noiseReduction 0.01..97|false`、`noiseFloorDb -80..-20`、`highpassHz 20..400|false`、
   `equalizer ≤8 段 {frequency 20..20000, gainDb ±18, q 0.1..10}`；`false/"off"` 关闭；
   非法设置被忽略（不静默截断）。`audioEnhance` 在 `loudnorm` **之前**且只施加一次。
6. 字幕与音轨（assemble）：`subtitles:[{text,startSec,endSec}]`（单调、≤2 行、底部安全区）、
   `audioTracks:[{fileRef,volume?,delaySec?,loop?,role?}]`；默认确认是否允许覆盖现有输出/重跑。

## 操作步骤

1. 环境预检：确认服务/FFmpeg 可用（`node bin/openreel.mjs doctor --json`），记录任务契约
   （意图/边界/验收标准）及是否允许安装、发布（默认否）。任何模型下载只能由
   `bootstrap.mjs --only=... --yes` 白名单流程触发，本技能不执行安装。
2. 选接口：
   - 转码：`POST /api/render/transcode`（`{uploadId, crfLevel?, preset?, scaleWidth?, fps?,
     loudness?, audioEnhance?}`）；单遍处理，适合简单缩放/编码。
   - 合成：`POST /api/render/assemble`（`{segments, audioTracks?, subtitles?, width, height, fps,
     outputFormat, loudness?, audioEnhance?}`）；分块渲染按 `OPENREEL_RENDER_CHUNK_SECONDS`
     （默认 10）切分，分块签名包含输入哈希与设置；修改 `audioEnhance` 会失效并重跑全部块。
   - 审片：`POST /api/render/look`（`{jobId? | videoPath?/videoUrl? | plan? | project?, count?,
     times?, range?, noSheet?, audioEnhance?}`）；只读检查联系表/缺陷/响度/音频信号。
   - 视频后处理：`POST /api/videogen/jobs/:id/eval`（自动自检）、
     `POST /api/videogen/jobs/:id/upscale`（480p 审片通过后转 720p 发布版）、
     `POST /api/videogen/jobs/:id/clips`（1–2 分钟 9:16 切片，按分镜边界）。
3. 提交与跟踪：记录返回的 job id；用 `GET /api/render/jobs/:id`（CLI `render <job-id>`）轮询
   直到 `state=done`；可用 `GET /api/render/jobs/:id/events` 观察进度；`POST /api/render/jobs/:id/cancel`
   取消。失败时读取错误、修正参数后最多重试 2 次，仍失败则报告，不无限循环。
4. 成片验收：
   - `state=done` 且文件/URL 来自任务返回。
   - `ffprobe`（`node bin/openreel.mjs media probe <file>`）核对分辨率/帧率/时长与契约一致。
   - `look` 报告：`ok`、`checks`（白闪/重复帧/长静止/黑帧/结构/响度/`audio_signal`）、
     `issues`、`loudness.withinTarget`；有音频时记录 `audio.noiseFloorDb/rmsLevelDb/peakLevelDb/
     spectrumPath`，传 `audioEnhance` 时记录 `audio.enhanced` 前后对比。
   - 视频任务 eval 报告：`loudness`、`audio`（顶层；注意 `look` 子报告不重复音频字段）、
     字幕安全区与无全黑/长静止。
   - 字幕烧录不可用（drawtext/libass 缺失）时报告降级，不得默认为已烧录。
5. 交付：保留 job id、输出路径/URL、ffprobe 摘要、look/eval 结论与仍存在的问题；未通过不得
   声称「完成」，也不得自动发布（需 `publish` 技能 + 用户明确确认）。

## 常用命令与校验

```bash
node bin/openreel.mjs doctor --json
node bin/openreel.mjs render <render-job-id>
node bin/openreel.mjs look <render-job-id> --count 12
node bin/openreel.mjs look ./review.mp4 --count 12 --no-sheet
node bin/openreel.mjs media probe ./review.mp4
node skills/video-pipeline/scripts/doctor.mjs --profile m6-32gb --strict
node scripts/cli-smoke.mjs
# 音频处理前后 fixture 证据（试听样例 + ebur128/astats/频谱 PNG）
pnpm audio:evidence
# 模型完整性（下载仍只走 bootstrap --only=... --yes）
node skills/video-pipeline/scripts/models-lock.mjs verify --json
```

API 例子（JSON 结果以服务端返回为准）：

```bash
curl -s -X POST http://127.0.0.1:4000/api/render/assemble \
  -H 'content-type: application/json' \
  -d '{"segments":[{"fileRef":"<uploadId>"}],"width":1280,"height":720,"fps":24,
       "outputFormat":"mp4","loudness":"short-video","audioEnhance":"voice"}'
# 之后:
curl -s http://127.0.0.1:4000/api/render/jobs/<jobId>
```

## 禁止项

- 禁止伪造 job id/输出路径/时长/评分；一切以工具与 ffprobe/eval 返回为准。
- 禁止并发提交重型任务或绕过 GPU 锁；禁止手写 `git clone`/`pip install`/`curl` 下载模型。
- 在 `LOCAL_ONLY=1` 时禁止云端图像/视频/BGM/TTS 兜底。
- 禁止在未验收/未确认时覆盖已有输出、批量重跑或发布；发布必须单独确认。
- 禁止静默忽略 `audioEnhance` 非法参数、字幕烧录降级、响度超限或缺失音频流。
- 禁止在命令/日志/prompt 中写入 API Key、Cookie 或凭据；模型只用 `opencode` 免费池。

## 交付格式

```text
意图：…
边界：…
已加载技能：ai-fde-hub-master → render →（按需 technical-validation →）quality-gate
执行：接口/参数 + job id；是否分块/重试/降级
证据：state、ffprobe 摘要、look/eval checks 与 audio 字段（必要时 spectrumPath）
结论：通过 / 未通过（原因 + 下一步）
```
