# 摄影指导提示词预设（④ 摄影指导）

> 来源：用户提供的「Cinematography｜摄影指导」（景别、焦距、光圈、构图、灯光、色彩，攻克“AI味”）。
> 项目入口：ComfyUI `storyboard-first-frame`（`PROMPT`/`NEGATIVE`）、`/api/videogen/scripts` `keyImageMode: style`、`article-to-video-script` 关键帧提示词。
> 适用：ComfyUI 文生图首帧/关键帧，SDXL，默认 1280×720、≤30 steps。

## 1. 用途

将摄影参数固化为可复用的提示词片段，注入 `storyboard-first-frame` 的 `PROMPT` 与 `NEGATIVE`，避免每次由 LLM 自由发挥导致风格散乱、AI 味重。

默认预设（`skills/comfyui-autonomous/workflows/storyboard-first-frame.defaults.json`）已包含基础 cinematic 片段；本文件在此基础上细化六个维度。

## 2. 六维度提示词片段（中文 + 英文标签）

### 2.1 景别（Shot Size）
| 选项 | 提示词片段 | 适用场景 |
|---|---|---|
| 极近景 | extreme close-up, macro detail, fill the frame | 眼睛、产品细节、文字特写（避免生成真实文字） |
| 特写 | close-up, tight framing, subject fills most of frame | 人物面部表情、关键动作 |
| 中景 | medium shot, waist-up, standard framing | 人物对话、单人出镜 |
| 全景 | full shot, head-to-toe, full body | 人物全身动作、环境互动 |
| 远景 | wide shot, establishing shot, distant view | 场景建立、空间关系 |

### 2.2 焦距（Focal Length）
| 选项 | 提示词片段 | 效果 |
|---|---|---|
| 24mm | 24mm lens, wide angle, slight distortion | 环境感强，适合场景建立 |
| 35mm | 35mm lens, natural perspective | 接近人眼，纪实感 |
| 50mm | 50mm lens, standard, balanced | 肖像与物品平衡 |
| 85mm | 85mm lens, portrait, compressed background | 人像虚化，背景压缩 |
| 135mm | 135mm lens, telephoto, strong compression | 远距离压缩，主体突出 |

### 2.3 光圈（Aperture）
| 选项 | 提示词片段 | 效果 |
|---|---|---|
| f/1.4 | f/1.4, very shallow depth of field, heavy bokeh | 极虚化，主体突出 |
| f/2.8 | f/2.8, shallow depth of field, soft bokeh | 适度虚化，人像常用 |
| f/5.6 | f/5.6, moderate depth of field | 前景背景较清晰 |
| f/8 | f/8, deep depth of field, sharp throughout | 全景清晰，建筑/场景 |

### 2.4 构图（Composition）
| 选项 | 提示词片段 |
|---|---|
| 三分法 | rule of thirds, off-center subject |
| 对称 | symmetrical composition, centered |
| 中心 | centered composition, focal point |
| 引导线 | leading lines, diagonal composition |
| 框中框 | frame within frame, natural framing |

### 2.5 灯光（Lighting）
| 选项 | 提示词片段 |
|---|---|
| 自然光 | natural light, soft daylight, window light |
| 侧光 | side lighting, dramatic shadows, chiaroscuro |
| 逆光 | backlighting, rim light, silhouette |
| 柔光 | soft light, diffused, even illumination |
| 电影灯光 | cinematic lighting, moody, volumetric |
| 霓虹 | neon lights, cyberpunk, colorful glow |

### 2.6 色彩（Color）
| 选项 | 提示词片段 |
|---|---|
| 暖色调 | warm color palette, golden hour, orange teal |
| 冷色调 | cool color palette, blue tint, moody |
| 对比色 | complementary colors, high contrast |
| 单色 | monochromatic, single color tone |
| 低饱和 | desaturated, muted colors, film look |
| 电影调色 | film grade, cinematic color, LUT look |

## 3. 默认组合示例（720p 分镜首帧）

**正面提示词（PROMPT）：**
```
cinematic storyboard keyframe, film still, {{SHOT_SIZE}}, {{FOCAL_LENGTH}}, {{APERTURE}}, {{COMPOSITION}}, {{LIGHTING}}, {{COLOR}}, detailed lighting, coherent composition, 35mm film grain, high detail
```

**负面提示词（NEGATIVE）：**
```
lowres, blurry, watermark, text, logo, signature, deformed, extra fingers, bad anatomy, plastic skin, cgi, oversaturated, distorted face, wrong perspective
```

> 禁止画面内出现真实文字、Logo、水印、伪造 UI（article-to-video-script 与 quality-gate 硬性禁止）。

## 4. 注入方式

在 `comfy_compose_and_run` 中使用模板 `storyboard-first-frame`，参数示例：

```json
{
  "template": "storyboard-first-frame",
  "params": {
    "PROMPT": "cinematic storyboard keyframe, close-up, 85mm lens, f/2.8, rule of thirds, side lighting, warm color palette, detailed lighting",
    "NEGATIVE": "lowres, blurry, watermark, text, logo, deformed, extra fingers, cgi, oversaturated",
    "WIDTH": 1280,
    "HEIGHT": 720,
    "STEPS": 24,
    "CFG": 6,
    "SEED": 42
  }
}
```

摄影参数由 video-director 在分镜阶段选定，固化后不随每次生成随机变更，保证角色与场景的视觉连续性。
