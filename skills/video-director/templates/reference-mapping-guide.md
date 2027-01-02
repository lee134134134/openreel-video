# ③⑥⑦ 方法论到本地栈的映射指南（Google Flow / Veo 方法迁移）

> 来源：用户提供的 ③ Google Flow Scripting、⑥ Google Flow Prompting、⑦ Veo Flow Prompting。
> 项目入口：ComfyUI `storyboard-first-frame` / `storyboard-character-consistency`、`article-to-video-script`、indexTTS2、后端 `/api/videogen/*`。
> 核心约束：当前栈只用免费模型（`opencode *-free` + 本地 ComfyUI/LTX + indexTTS2），**不引入 Google Flow、Veo 或任何云端/付费视频模型**；仅借鉴其方法论，映射到本地可执行入口。

## 1. 为什么不直接用 Google Flow / Veo

- 硬边界：只走 `opencode` 的 `*-free` 模型；`LOCAL_ONLY=1` 时禁止云端图像/视频/TTS。
- Google Flow / Veo 属云端生成模型，不在免费模型白名单，且无本地 API 入口。
- 结论：**方法可迁移，平台不可搬用。** 下表给出等价替换。

## 2. 方法映射表

| ③⑥⑦ 原方法 | 核心主张 | 本地栈等价入口 | 实现说明 |
|---|---|---|---|
| ③ Google Flow Scripting | 多镜头剧本、角色设定、参考图规划、前后镜头衔接 | `article-to-video-script` 分镜表 + ComfyUI `storyboard-character-consistency` | 角色设定写入分镜表“视觉素材/资产状态”；参考图作为 `REF_IMAGE_1`；前后衔接靠“连续性锚点”（角色/服装/场景/道具逐字复用） |
| ⑥ Google Flow Prompting | 参考图、首尾帧、人物动作和场景控制 | `storyboard-first-frame` + LTX I2V 首尾帧 | 首帧由 storyboard-first-frame 出图；尾帧/补帧由 LTX I2V；提示词固化摄影预设（cinematography-prompt-presets） |
| ⑦ Veo Flow Prompting | 复杂动作、运镜、对白、环境音效、多镜头指令 | `article-to-video-script` 运镜字段 + indexTTS2 + BGM 授权音乐 + `digital-human-real` | 运镜写入分镜表“转场/运动”；对白由 indexTTS2 合成；环境音/BGM 从 Pixabay 授权音乐选取；数字人表演（眼神/眨眼/口型/停顿/姿势）按 `digital-human-real` 十一条核心规则 |

## 3. 角色一致性的本地实现（替代 ③ 的“角色设定”）

当前 ComfyUI `storyboard-character-consistency` 模板需 IP-Adapter + OpenPose ControlNet（M6 环节已标记部分依赖缺失）。在依赖齐全前，采用降级方案：

- **锚点图复用**：同一角色在所有分镜中使用同一张参考图路径，`keyImageMode: character`，外观文本在提示词中逐字复用。
- **负面提示词锁肤色/发型**：在 NEGATIVE 中加入锁定特征（如 `changing clothes, different hairstyle, different face`）。
- 待 ControlNet/OpenPose 依赖补齐后，再启用 `storyboard-character-consistency` 进行 IP-Adapter 锁形。

## 4. 首尾帧与运镜的本地实现（替代 ⑥⑦）

- **首尾帧**：`storyboard-first-frame` 生成首帧（1280×720）→ 交给 LTX-video/FastMetal 做 I2V 视频片段（≤4s）→ 多段拼接。
- **运镜指令**：写入分镜表“转场/运动”字段（推拉摇移、快切、缩放 100%→106%），后期由 FFmpeg `zoompan` / 裁切实现，不依赖模型生成运镜。
- **多镜头指令**：分镜表每行一个镜头，时间码精确到秒，由 `/api/videogen/scripts` 串行调度 ComfyUI → FFmpeg。

## 5. 验收

- [ ] 所有图像/视频生成只走 ComfyUI/LTX/FastMetal，无 Google Flow/Veo 调用。
- [ ] 提示词通过 `prompt-lint-checklist.md`（P1–P9）后才提交 ComfyUI。
- [ ] 角色参考图路径在分镜表中统一，不得随镜头更换参考图。
- [ ] 证据记录在 `article-to-video-script` 输出的分镜表 + `quality-gate` 结论中。
