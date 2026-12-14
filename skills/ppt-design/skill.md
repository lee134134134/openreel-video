# PPT Design Skill

面向「AI 视频自动化流水线」的幻灯片设计约束层：把分镜文本变成**一屏一观点**的
结构化数据，并生成留白配图提示词。它不渲染长视频帧，只产出 schema 合法的 deck JSON，
交给前端渲染组件或 FFmpeg 合成。

## 何时使用

- 需要把 Markdown 讲稿拆成幻灯片分镜时。
- 需要约束 LLM 的排版输出（字数、版式、信息密度）时。
- 需要为分镜生成「主体居右、左侧留白」的背景配图时。

## 在流水线中的分工

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| OpenCode 免费模型 | 拆稿、提炼标题/要点、写配图提示词 | 拼 ComfyUI 节点图、猜节点 ID |
| indexTTS2 | 逐段配音，是**唯一时间基准** | 排版 |
| ComfyUI | 按固定工作流出图（禁止画面文字） | 长视频帧渲染 |
| 本 Skill | 信息密度、版式槽位、配色、校验与自愈 | 音画合成 |
| FFmpeg / 前端 | 文字排版、卡片网格、zoompan 运镜、合成 | 生成内容 |

## 目录结构

```
skills/ppt-design/
├── skill.md                 # 本文件
├── slide-schema.json        # deck JSON Schema（硬性上限）
├── themes.json              # 60-30-10 配色、字体阶梯、运镜参数
├── validator.mjs            # 零依赖校验器 + 自动分页/压缩/版式回退
├── examples/
│   ├── deck.example.json    # 合法示例
│   └── deck.messy.json      # 故意违规的样例，用于自测 --fix
└── comfy/
    ├── workflow.t2i.json    # 固定工作流（仅公共节点，无 CUDA 依赖）
    ├── mapping.json         # 参数 → 节点/输入 的显式映射
    └── render-blank.mjs     # 最小闭环：注入 → 提交 → 轮询 → 取图
```

## Deck 格式

```json
{
  "version": "1.0",
  "title": "本地 AI 视频流水线",
  "theme": "midnight",
  "resolution": { "width": 1280, "height": 720 },
  "slides": [
    {
      "id": "s02",
      "layout": "split_left_right",
      "title": "语音决定时间轴",
      "bullets": ["indexTTS2 先出声", "毫秒时长锁定画面"],
      "emphasis": ["时间轴"],
      "image": { "prompt": "abstract audio waveform on the right side" },
      "narration": "先把每段配音合成出来，读到精确时长，再决定画面停留多久。"
    }
  ]
}
```

`durationMs` 由 indexTTS2 的音频时长回填，**不要**让 LLM 猜。

## 版式槽位（禁止自由坐标）

| layout | 结构 | 额外约束 |
| --- | --- | --- |
| `split_left_right` | 左右分栏 | 必须有 `image`，提示词要求主体居右、左侧留白 |
| `hero_quote` | 居中大字报 + 暗角 | 最多 1 条要点 |
| `three_cards` | 顶部标题 + 三列毛玻璃卡片 | 必须恰好 3 条要点 |
| `data_chart` | 左侧结论 + 右侧矢量图 | 必须有 `chart`（2~5 个数据点） |

非法版式、缺失图表、卡片数量不对时，`validator.mjs --fix` 会自动回退到
`split_left_right`，并把细节移入 `narration`。

## 信息密度与视觉规则

- 标题硬上限 **12 个汉字**（超过 10 个警告），要点每页 **最多 4 条**、每条 **≤15 字**。
- 留白率 **35%~45%**，见 `themes.json` 的 `whitespace`。
- 60-30-10：60% 深色底 + 30% 同色系半透明容器 + 10% 单一强调色；
  禁用纯黑 `#000000` 与纯白 `#FFFFFF`。
- 全片只用一个无衬线字族，三级字号阶梯 `title / body / detail`。
- 运镜：缩放 100%~106%，平移 ≤ 宽度 5%，入场 0.35~0.5s 快出慢停；
  同章节硬切或 0.25s 叠化。

## 校验器

```bash
# 只校验，不改文件
node skills/ppt-design/validator.mjs deck.json

# 清洗并输出（压缩、自动分页、版式回退、拼风格后缀）
node skills/ppt-design/validator.mjs deck.json --fix --out deck.fixed.json

# 强制主题 + JSON 报告
node skills/ppt-design/validator.mjs deck.json --theme warm-umber --json
```

`--fix` 的清洗顺序：主题回退 → id 规整 → 版式回退 → 标题/要点压缩（溢出进
`narration`）→ 超页拆分 → 版式相关的自愈 → 拼接全局风格与留白后缀词。

## ComfyUI 最小闭环

前提：本地 ComfyUI 已启动。Apple Silicon 上按规范使用：

```bash
python main.py --force-fp16 --lowvram --use-pytorch-cross-attention
```

也可以指定已有实例：`COMFYUI_BASE_URL=http://127.0.0.1:8188`。

```bash
# 只看参数注入结果（不提交）
node skills/ppt-design/comfy/render-blank.mjs --dry-run --seed 42

# 生成一张 832x480 留白图（默认 euler / 8 steps）
node skills/ppt-design/comfy/render-blank.mjs
```

`mapping.json` 是唯一允许改节点绑定的地方：每个参数声明 `{ "node": "5",
"input": "seed" }`。脚本会先校验所有 node/input 真实存在（杜绝拼写错误静默丢参），
再注入参数并检查是否还有 `__PLACEHOLDER__` 残留。

- 采样器默认 `euler`，分辨率默认 832×480，均可用参数覆盖，但受 1080p 上限约束。
- 默认持有 `comfy/.render.lock`，同一时刻只跑一个任务；陈旧锁按 PID 自动清理。
- 出图只使用公共 HTTP API，不依赖 CUDA/TensorRT 插件。
- 提示词会追加负向词，但 ComfyUI 仍可能画出文字；`validator.mjs` 会对含文字类
  词汇的正向提示词给出警告。

## 自测

```bash
node skills/ppt-design/validator.mjs skills/ppt-design/examples/deck.example.json
node skills/ppt-design/validator.mjs skills/ppt-design/examples/deck.messy.json --fix --out /tmp/deck.fixed.json
node skills/ppt-design/validator.mjs /tmp/deck.fixed.json
node skills/ppt-design/comfy/render-blank.mjs --dry-run
```
