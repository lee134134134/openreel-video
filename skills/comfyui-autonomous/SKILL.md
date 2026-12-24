---
name: comfyui-autonomous
description: 用 comfyui-mcp 自主编排并执行本地 ComfyUI：分镜首帧文生图、角色一致性、局部重绘、放大修复；自动校验并安装缺失的 Custom Nodes / 模型权重，执行前获取全局 GPU 锁，成功后把新工作流沉淀为技能模板。
---

# ComfyUI 自主编排与环境自愈

这是 **编排契约**：你（免费大模型）只负责选模板、填参数、读错误、修补 JSON；
真实的节点安装、模型下载、队列调度、GPU 互斥由 `comfyui-mcp` 工具完成。
**不要手写 shell 去 git clone / pip install / 下载模型，也不要从零猜节点连线。**

> 工具名说明：MCP 内部工具名是 `comfy_inspect_env` 等；在 OpenCode 会话里带服务器前缀，
> 实际显示为 `comfyui_comfy_inspect_env`。以运行时工具列表为准，下文用短名指代。

## 何时使用

- 需要给分镜生成 **首帧图 / 关键帧图**（720P 主体视频由本地 FastMetal-5B-QAD 负责，不要用 ComfyUI 抢这个活）。
- 需要 **角色一致性**（同一人物跨镜头）：IP-Adapter + ControlNet。
- 需要 **局部重绘 / 扩图 / 去瑕疵**、**口播数字人对口型预处理**、**画质超分增强**。
- ComfyUI 报缺节点/缺模型，需要自动补齐并重启。

## 工具

| 工具 | 用途 |
| --- | --- |
| `comfy_inspect_env` | 查 ComfyUI 是否在线、版本、设备、已装节点数、模型目录、GPU 锁状态 |
| `comfy_validate_workflow` | 静态校验工作流：缺哪些节点类、缺哪些模型文件 |
| `comfy_auto_install_deps` | 按白名单装插件（git clone + pip）、按镜像下载模型（断点续传+校验）、重启并等待恢复 |
| `comfy_compose_and_run` | 填参数/上传图片音频 → 获取 GPU 锁 → 提交队列 → 等完成 → 下载输出，返回绝对路径 |
| `comfy_save_skill_workflow` | 把跑通的新工作流 + 适用场景存成模板，越用越聪明 |

## 标准 SOP（每次执行任务都必须走完闭环）

```
查环境 → 选模板/编排 → 校验依赖 → 缺失则自动安装 → 获取全局内存锁 → 提交执行 → 释放锁 → （成功则）沉淀模板
```

1. **查环境**：`comfy_inspect_env`。`ok=false` 时先报告 ComfyUI 未启动，不要盲目提交。
2. **选模板**：优先从黄金模板库选，只在参数上改，不要重画节点图。没有合适模板才动态组装。
3. **校验**：`comfy_validate_workflow`（`template` + `params`）。必须 `ok=true` 才能执行。
4. **自愈**：`ok=false` 时把 `missingNodes` 与 `modelDownloads` 原样传给 `comfy_auto_install_deps`。
   - 插件安装后会自动重启 ComfyUI 并阻塞等待 `/system_stats` 恢复。
   - 模型缺下载地址时，报告需要用户在 `model-sources.json` 里补 URL/HF 仓库，不要瞎编地址。
5. **执行**：`comfy_compose_and_run`。它内部会获取全局 GPU 锁（与 FastMetal / indexTTS2 互斥），
   你不需要也不允许自己再起并发任务。
6. **收尾**：失败先读错误（通常是参数值不在枚举、模型名不对、显存不足），修 JSON 再试；
   成功且这套图值得复用，则调用 `comfy_save_skill_workflow` 沉淀。

## 黄金模板库（`workflows/`）

| 模板 | 场景 | 必填参数 | M6 可用性 |
| --- | --- | --- | --- |
| `storyboard-first-frame` | 高清分镜首帧文生图（1280×720） | `PROMPT` | ✓ 可用（SDXL 已装） |
| `storyboard-character-consistency` | 参考图角色一致性（IP-Adapter + OpenPose ControlNet） | `PROMPT`, `REF_IMAGE_1` | ✗ 暂不可用（缺 `controlnet/control_v11p_sd15_openpose.pth` 与 OpenPose 预处理节点） |
| `storyboard-upscale-detail` | 放大 + 低 denoise 细节修复（2560×1440） | `INPUT_IMAGE` | ✗ 已下线（`upscale_models/` 为空；720p 发布改由审核后的 ffmpeg upscale 阶段完成） |

每个模板旁边有 `<name>.defaults.json`：未传的参数自动用默认值，你只需要传必填项和想改的项。
`workflows/index.json` 记录了每个模板的适用场景、必填/可选参数，选模板前先读它。

> 角色一致性模板在运行时还需要 `models/clip_vision/` 下的 CLIP Vision 编码器
> （IPAdapterUnifiedLoader 内部加载，不体现在工作流 JSON 里）。缺它时该模板会运行时报错，
> 可把 `model-sources.example.json` 里的 CLIP-ViT-H 条目补进 `model-sources.json` 后自动下载。

### 参数注入规则

- 模板里用 `__TOKEN__` 占位；`params` 的键就是去掉下划线的 TOKEN 名，例如 `{"PROMPT": "...", "WIDTH": 1280}`。
- 数字请传数字（`"SEED": 42` 而不是 `"42"`），否则 ComfyUI 会拒绝。
- 本地图片/音频路径：直接放进 `params`（如 `REF_IMAGE_1: "/abs/a.png"`）会自动上传；
  也可用 `uploads: [{token, path}]` 显式指定。上传后 token 会被替换成 ComfyUI 的输入名。
- 输出目录默认 `COMFYUI_OUTPUT_DIR`；返回的 `primary`/`files` 是本地绝对路径，可直接交给后续视频/合成步骤。

### 调用示例

```json
// 1. 校验
{ "name": "comfy_validate_workflow", "arguments": {
  "template": "storyboard-first-frame",
  "params": { "PROMPT": "雨夜霓虹街道，侦探回头，电影分镜首帧", "WIDTH": 1280, "HEIGHT": 720, "SEED": 7 }
} }

// 2. 自动补齐（把上一步的 missingNodes / modelDownloads 原样传入）
{ "name": "comfy_auto_install_deps", "arguments": {
  "missingNodes": ["IPAdapterUnifiedLoader"],
  "missingModels": [{ "filename": "sd_xl_base_1.0.safetensors", "hfRepo": "stabilityai/stable-diffusion-xl-base-1.0", "directory": "checkpoints" }],
  "restart": true
} }

// 3. 执行
{ "name": "comfy_compose_and_run", "arguments": {
  "template": "storyboard-character-consistency",
  "params": { "PROMPT": "同一角色，正面半身，看向镜头", "REF_IMAGE_1": "/abs/ref.png", "SEED": 7 },
  "outputName": "shot-001-first-frame"
} }

// 4. 沉淀一套刚跑通的新图
{ "name": "comfy_save_skill_workflow", "arguments": {
  "name": "storyboard-closeup-ipadapter",
  "description": "角色特写分镜：IP-Adapter 权重 0.9，适合半身近景",
  "workflow": { "1": { "class_type": "KSampler", "inputs": { "seed": 42 } } },
  "tags": ["分镜", "特写", "角色一致性"]
} }
```

## 失败处理

| 现象 | 处理 |
| --- | --- |
| `ComfyUI 不可达` | 报告并停止；让用户启动 ComfyUI，或检查 `COMFYUI_BASE_URL` |
| `缺失节点` | 交给 `comfy_auto_install_deps`；未收录的插件如实报告，不要猜仓库 |
| `缺失模型` | 有下载源就自动下载；没有就要求用户在 `model-sources.json` 补源 |
| `value_not_in_list` | 读错误里的 `可选:` 列表，把参数改成列表中的值；不要反复原样重试 |
| `GPU 资源忙` | FastMetal/indexTTS2 正在占用统一内存：等待或调大 `lockWaitMs`，禁止绕过锁 |
| 生成超时 | 检查分辨率/步数是否过大（24GB 机器建议 ≤1280×720、≤30 steps） |
| 安装后未恢复 | 检查 `COMFYUI_RESTART_CMD` / `COMFYUI_PID_FILE`；报告日志尾部 |

## 并发与内存纪律（Apple Silicon 24GB）

- 同一时刻只允许一个重型加速器任务：ComfyUI、FastMetal、indexTTS2 共用一把全局锁（`~/.openreel/gpu-lock`）。
- 720P 主体视频永远交给 FastMetal；ComfyUI 只做静帧、局部、超分、口型预处理。
- 批量出图也逐张执行；先出低分辨率草稿，再对选中的图放大精修。

## 安全边界

- 插件只从内置/本地注册表白名单安装，仓库主机必须在 `COMFYUI_REPO_ALLOW_HOSTS` 内。
- 不执行插件自带的 `install.py`（任意代码）；只跑 `pip install -r requirements.txt`。
- 模型只从 `COMFYUI_DOWNLOAD_ALLOW_HOSTS` 白名单主机下载；重定向的每一跳都会校验。
- 永远不要把 `HF_TOKEN`、API Key 写进 prompt、工作流或日志。

## 与其它技能的关系

- [`skills/video-pipeline`](../video-pipeline/skill.md)：整条视频流水线的档位与串行调度；本技能是其中 ComfyUI 出图环节的“自主版”。
- 分镜 Schema 与校验器见 [`skills/ppt-design`](../ppt-design/skill.md)；工作流参数注入契约见 `workflows/index.json`。
- 后端 `apps/server` 通过 `GpuResourceLockService` 使用同一把锁；MCP 与后端不会互相抢占。
