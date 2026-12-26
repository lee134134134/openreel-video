---
name: subtitle
description: OpenReel 字幕制作、对齐、样式与烧录验收技能。用于把已审核文本或已有 SRT/ASS 做成时间单调、不重叠、底部安全区、最多两行的字幕，并验证烧录或显式报告降级；不负责生成画面/配音或平台发布。
---

# Subtitle — 字幕制作与烧录验收

## 角色与边界

你负责字幕内容与时间轴的正确性、样式安全区与渲染后可见性检查。**不编造时间对齐、不伪造烧录
成功，也不在无字体/无 drawtext/无 libass 时静默跳过字幕。** 语音合成/口播稿转写不在本技能内
（需要配音用 `tts`/`oral-presenter` 技能；自动转录当前不在 AI 工具目录中，需从素材或用户文本
获取字幕文本）。

- 做：基于已审核文本/口播稿/已有字幕创建、拆分、合并、修订时间轴；`import_srt` 导入 SRT；
  设置全局字幕样式；通过渲染请求烧录字幕；抽帧验收安全区与字形；输出可回退的 SRT/ASS 文件。
- 不做：生成未审核事实、把无字幕素材假装转写、生成视频画面、自动发布。

## 输入清单

1. 已审核字幕文本或 SRT/ASS（不得把未核实内容直接做成字幕发布）；目标语言。
2. 时间基准：最终音频/旁白（TTS 时长或视频时长）、帧率与画幅。
3. 样式约束：默认底部安全区、最多 2 行；中文用 `PingFang SC` / `Noto Sans CJK SC`
   （`FFMPEG_DRAWTEXT_FONT` 可按项目覆盖，默认 macOS 为 `PingFang SC`，其它平台 `sans`）。
4. 交付形态：仅项目内字幕（`add_subtitle`/`update_subtitle`）还是成片烧录
   （`/api/render/assemble` 的 `subtitles` 或视频任务）。

## 操作步骤

1. 先读项目/素材状态：确认语言、音频时长、现有字幕轨道与画幅；TTS 音频先确认时长与文本匹配。
2. 切分文本：每屏最多 2 行，按语义断句；中文按约 ≤18–20 字/行、英文避免单词中间断行；
   标点与数字保持可读，不覆盖人物人脸/画面要点。
3. 对齐时间：各条 `startSec/endSec` 必须单调递增且不重叠（`end <= 下一条 start`），
   单条时长覆盖朗读语速（默认中文约 4–5 字/秒，按实际配音校准），不早于配音开始、
   不晚于结尾；无音频日期的素材先确定时间基准再写入，禁止凭感觉填时间。
4. 写入：编辑器内用 `add_subtitle` / `update_subtitle` / `remove_subtitle` / `import_srt` /
   `set_subtitle_style`（ID 必须来自状态查询）；服务端 assemble 用
   `subtitles: [{text, startSec, endSec}]`。删除已有字幕属于破坏性操作，先确认。
5. 烧录与样式：`POST /api/render/assemble`（或 `transcode` 路径由后端探测）渲染；后端探测
   `drawtext`，无 libfreetype 时用 libass 生成 ASS，仍不可用时字幕会被跳过且**渲染仍成功**——
   必须在答复中报告这一降级并返回可用 SRT/ASS 作为替代，不得称已烧录。
6. 验收：渲染完成后用 `look` 取联系表/抽帧，检查底部安全区、最多两行、无方块/错位/溢出；
   用 ffprobe 确认分辨率、时长与字幕时间轴一致。

## 关键参数与默认值

| 参数 | 规则 |
| --- | --- |
| 时间 | 秒；`startSec >= 0`、`endSec > startSec`、相邻不重叠；按音频实际时长截断 |
| 行数 | 最多 2 行；超长先拆条，不缩小到不可读 |
| 安全区 | 底部安全区；左右留边，避开下沿字幕/进度条与画面关键信息 |
| 字体 | 中文 `PingFang SC` 或 `Noto Sans CJK SC`；`FFMPEG_DRAWTEXT_FONT` 覆盖后需实际渲染验证 |
| 样式 | 全局样式通过 `set_subtitle_style`；需要逐条不同样式时说明限制，不伪造未生效样式 |

## 校验命令与证据

```bash
# 渲染后抽帧查看字幕是否在状态/是否缺字体（本地文件先上传或传 job id）
node bin/openreel.mjs look <renderJobId> --count 12
node bin/openreel.mjs look ./review.mp4 --count 12 --no-sheet
node bin/openreel.mjs media probe ./review.mp4
node bin/openreel.mjs doctor --json
```

若使用 `look` 的 JSON 报告，记录 `ok`、`checks`、`issues`；字幕烧录有 CSS/ASS 文件时保留
路径或内容摘要。渲染 job 详情用 `node bin/openreel.mjs render <renderJobId>` 记录状态与
输出路径；未抽帧验证不得勾选「字幕可见」。SRT/ASS 替代文件必须可被播放器/ffmpeg 加载。

## 禁止项

- 禁止字幕时间重叠、倒退、为对齐而删除真实内容、重叠文本或超过 2 行。
- 禁止伪造语音识别/时间戳/翻译结果；未确认的文本先让用户或上游审核。
- 禁止静默跳过或因字体缺失直接交付无字幕成片；必须报告并给出替代方案。
- 禁止让字幕遮挡核心主体/画面文字/平台 UI 安全区；禁止使用未授权字体文件。
- 禁止在字幕中泄露密钥、隐私或未授权版权内容；发布前服从 `quality-gate`。

## 交付格式

```text
意图：…
边界：…
已加载技能：ai-fde-hub-master → subtitle →（按需 technical-validation →）quality-gate
执行：字幕条数/时间范围、样式、烧录或替代路径
证据：look/ffprobe/job 状态、抽帧或安全区检查结果
结论：通过 / 未通过（原因 + 下一步）
```
