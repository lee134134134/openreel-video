# Prompt Lint 生成前质检清单（⑧ Prompt Lint）

> 来源：用户提供的「Veo Prompt Lint｜生成前质检」（消耗积分前先查提示词矛盾、遗漏描述、不合理镜头）。
> 项目入口：`quality-gate` / `technical-validation`，在 `comfy_compose_and_run` 或 `/api/videogen/scripts` 提交前执行；不通过则阻断，返回修改清单。
> 适用：ComfyUI 文生图/文生视频提示词、后端分镜脚本提示词；本地免费模型，无云端积分浪费，但同理避免 GPU 时间无效消耗。

## 1. 检查时机

- 合成首帧/关键帧前（ComfyUI `storyboard-first-frame`）
- 提交分镜脚本前（`/api/videogen/scripts`）
- 文生视频/关键帧补帧前（LTX I2V / FastMetal）

## 2. 硬性检查项（必须全部通过）

| # | 检查项 | 合格标准 | 不合格处理 |
|---|---|---|---|
| P1 | 提示词不含画面内文字 | PROMPT/NEGATIVE 中无中英文汉字、字母、数字作为画面元素（仅允许在字幕层由 FFmpeg 烧录） | 返回“去除画面内文字” |
| P2 | 无水印/Logo/商标 | 不得要求模型生成真实品牌 Logo、客户标志、伪造 UI | 返回“移除品牌标识” |
| P3 | 单段时长合理 | ComfyUI 生成单段视频 ≤4s；后端分镜单镜头 ≤4s（默认档位） | 返回“拆分为更短镜头” |
| P4 | 分辨率/步数在档位内 | 出图 ≤1280×720，steps ≤30；视频 ≤832×480（480p 审片） | 返回“降低分辨率/步数” |
| P5 | 角色参考图存在 | keyImageMode: character 时，REF_IMAGE_1 路径需已校验存在 | 返回“补充参考图” |
| P6 | 首尾帧衔接说明 | 文生视频/补帧时需说明首尾帧如何衔接，避免跳变 | 返回“补充首尾帧描述” |
| P7 | 摄影参数在枚举内 | 景别/焦距/光圈/构图/灯光/色彩使用摄影预设中的合法值 | 返回“改用预设值” |
| P8 | 不含未授权音乐/音效 | 提示词或计划中不指定来源不明的 BGM；BGM 走 Pixabay 授权流程 | 返回“更换授权音乐” |
| P9 | 语言与承诺合规 | 中文表达，不夸大效果，不承诺具体流量/转化 | 返回“修正表述” |

## 3. 执行伪代码（由 quality-gate / technical-validation 实现）

```
lint(prompt, params):
  errors = []
  if contains_text_or_watermark(prompt): errors.append(P1)
  if contains_brand_or_logo(prompt): errors.append(P2)
  if params.steps > 30 or params.width > 1280 or params.height > 720: errors.append(P4)
  if params.keyImageMode == "character" and not exists(params.refImage): errors.append(P5)
  if errors: return { status: "REJECT", errors, action: "fix_and_resubmit" }
  return { status: "PASS" }
```

## 4. 与 quality-gate 的关系

Prompt Lint 是 `quality-gate` 发布前审核的**技术前置子检查**。`quality-gate` 给出 PASS / PASS WITH CHANGES / HOLD / REJECT 四状态；Prompt Lint 不通过时，`quality-gate` 至少应标记为 **PASS WITH CHANGES** 或 **HOLD**，并列出具体 P1–P9 项作为“必须修改”。

## 5. 记录模板

```
Prompt Lint 记录
- 模板：storyboard-first-frame / 视频模板
- 提示词摘要：前 200 字
- 参数：WIDTH/HEIGHT/STEPS/CFG/SEED/keyImageMode
- 检查结果：P1–P9 各通过/不通过/不适用
- 不通过项：[列表]
- 结论：PASS / REJECT（需修改后重新 lint）
```
