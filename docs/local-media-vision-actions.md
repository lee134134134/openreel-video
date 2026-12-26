# 本地媒体/视觉处理 Action 评估（ONNX / MediaPipe 抠像、人脸/美体参数）

- 状态：设计评估（先做设计文档，不引入新重型模型，未接入生产路径）
- 日期：2026-12-26
- 关联待办：`docs/openfilm-borrow-todo.md` P1-3-2
- 模型完整性：`models.lock` + `node skills/video-pipeline/scripts/models-lock.mjs verify`
- 边界：本轮只评估与定义契约；任何模型下载仍只允许走
  `node skills/video-pipeline/scripts/bootstrap.mjs --only=... --yes`

## 1. 现状盘点

### 1.1 浏览器端 MediaPipe（已存在）

| 模块 | 用途 | 模型/资源 | 位置 |
| --- | --- | --- | --- |
| `packages/core/src/ai/person-segmentation-worker.ts` | 人物抠像（自拍分割） | `selfie_multiclass_256x256.tflite`（16.4 MB，高质量）、`selfie_segmenter.tflite`（250 KB，快速回退） | `services/mediapipe/models/`（gitignore；经 Vite 本地路由提供） |
| `packages/core/src/ai/temporal-person-mask.ts` | 帧间掩码平滑（时间连续性） | 无 | 浏览器 Worker |
| `packages/core/src/ai/background-removal-engine.ts`、`auto-reframe-engine.ts` | 背景移除 / 自动改构图 | 复用人物掩码 | 浏览器 |
| `apps/web/src/services/avatar-presenter/face-tracker.ts` | 卡通数字人人脸关键点/表情 | `face_landmarker.task`（当前直接引用 Google CDN 模型 URL） | 浏览器 |

要点：

- 浏览器抠像 worker 默认本地优先（`/mediapipe-assets`、`/mediapipe-models`），
  本地缺失时还保留 CDN 回退开关（`remoteFallback`）。服务端不参与这条链路。
- `@mediapipe/tasks-vision@0.10.35` 的 wasm 资源同属浏览器 bundle。
- 人脸 tracker 的模型目前没有落到 `services/`，也不在 `models.lock` 里；离线/本地
  约束下这是已知缺口（未在本次改动处理）。

### 1.2 服务端 ONNX（已存在，仅深度/视差）

- `services/motion/parallax.py` + `services/motion/models/*.onnx`
  （`depth_anything_v2_small.onnx` 99 MB、`midas_small.onnx` 67 MB）。
- 调用方式：`apps/server/src/videogen/parallax-motion.service.ts` 通过
  `spawn` 调用本地 Python venv 脚本（不监听端口），供 2.5D 运镜使用。
- 这是“纯 ffmpeg 之外的本地原生媒体处理”的既有先例：独立 venv、按需探测二进制、
  `PARALLAX_SCRIPT` / `DEPTH_MODEL_PATH` 覆盖、模型缺失时降级。

### 1.3 ComfyUI 工作流（已存在，偏生成式）

来自 `skills/comfyui-autonomous/workflows/index.json`：

- `storyboard-first-frame`：SDXL 文生图首帧。
- `storyboard-character-consistency`：IP-Adapter（角色形象）+ OpenPose ControlNet（姿态），
  需要 `comfyui_controlnet_aux`、`ip-adapter-plus_sdxl_vit-h`、`OpenPoseXL2`。
- `storyboard-upscale-detail`：4x-UltraSharp 超分 + 低 denoise 细节修复。
- 没有专门的“逐帧抠像/人脸参数测量/美体参数”工作流；这类节点通常依赖额外自定义
  节点与下载数 GB 模型，且需要 ComfyUI 进程与 GPU 锁。

## 2. 候选方案对比

目标场景（若未来实现）：服务端对一个已上传的视频/图片批量产出掩码、人脸/人体
关键点或形态参数（例如用于后续裁剪、磨皮、美体/瘦身、字幕避让、数字人背景替换）。

| 方案 | 成本/依赖 | 延迟/吞吐 | 确定性 | 隐私/离线 | 许可与维护 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| A. ComfyUI 自定义节点工作流（BiRefNet/RMBG/SAM 等） | 需新节点 + 新模型（数百 MB 至数 GB），ComfyUI 进程与 GPU 锁；`bootstrap.mjs` 白名单扩展 | 逐帧/逐图排队，受 ComfyUI 启动与显存影响大 | 同输入 + 同 seed 基本稳定，但节点版本/采样随机性带来漂移，需逐帧缓存键强约束 | 本地可用；`LOCAL_ONLY=1` 下不可走云端兜底 | 各节点/模型许可证差异大，需逐个审计 | 适合生成式任务（换脸/风格化/超分），不适合轻量逐帧掩码 |
| B. Python ONNX Runtime 本地辅助服务/脚本（沿 `services/motion` 模式） | 复用或新增 venv（`onnxruntime`/`opencv`），模型数十 MB；需把权重登记到 `models.lock` 并纳入 `bootstrap.mjs` | CPU/CoreML 推理，批量串行；可与 ComfyUI 错峰，不占 Web 层 | 高（固定预处理、固定模型 SHA、无采样随机） | 完全本地；不上传素材 | 需要维护 Python 依赖；ONNX 模型许可需审核 | 最适合服务端批量抠像/参数提取；可复用现有 MediaPipe/ONNX 权重 |
| C. Node 原生 ONNX Runtime 直接内嵌 | 新增原生 npm 依赖，跨 macOS/桌面打包复杂；`.tflite` 需转换 | 进程内延迟低，但版本/架构绑定 | 高 | 本地 | 打包与升级成本高 | 不建议作为第一步 |
| D. 继续用浏览器 MediaPipe（预览/客户端） | 零新增后端依赖（模型已在 `services/mediapipe`） | 取决于用户设备 WebGL/WASM，无法做服务端无人值守批处理 | 高（可固定帧时间） | 本地优先，但现有 CDN 回退要关掉 | 已有代码 | 适合编辑器交互预览；不适合服务端自动成片/批处理 |

结论（推荐顺序）：**B（未来需要服务端确定性处理时） > D（交互预览维持现状） > A（仅在生成式换背景/风格化时）> C**。
现阶段：**不引入新重型模型，不新增生产 action**；先保留本设计与评估门槛。

## 3. 建议的 Action 契约（待未来实现）

若后续实现，建议作为本地上传解析后的受控 action（服务端模块或可选插件），而不是
直接暴露 FFmpeg 参数：

```text
action: "media.segment" | "media.faceMetrics" | "media.retouchParams"
input:  { assetId: string,              // 已注册 upload/job 输出
          targets: ["person","background","face","body"], // 或单一 target
          preset?: "fast" | "high",
          maxEdge?: number }            // 预处理尺寸上限
output: { jobId: string,
          maskUrl?: string,             // 掩码/alpha 视频或 PNG 序列
          previewUrl?: string,          // 带掩码的预览图/片
          metricsUrl?: string,          // 人脸/人体形态参数 JSON
          model: { id: string, sha256: string, size: number },
          frames?: number, fps?: number,
          warnings: string[] }
```

强制约束：

1. **输入隔离**：只接受已解析到 `DATA_DIR` 内、且通过 `storage.get(uploadId)` 的文件；
   拒绝任意路径与越界符号链接。
2. **模型来源**：模型必须已存在于 `models.lock`（`verify` 通过）且通过
   `bootstrap.mjs` 白名单安装；缺失时返回明确错误，**禁止**静默下载或回退 CDN。
3. **确定性缓存键**：`sha256(输入文件) + 模型 sha256 + preset + maxEdge`，命中缓存
   直接复用；逐帧参数固定，不引入随机采样。
4. **资源边界**：如果使用 GPU/MPS，一律走现有全局 GPU 锁协议
   （`docs/gpu-resource-lock-protocol.md`）；CPU 批量也需受并发上限/超时/取消控制，
   避免与 render/TTS 抢内存。
5. **本地优先**：`LOCAL_ONLY=1` 或 `VIDEOGEN_LOCAL_ONLY=1` 下禁止任何云端兜底。
6. **可观测性**：输出记录模型 id/sha、帧数、耗时；失败写入 job error，不吞掉异常。
7. **隐私**：默认不上传、不打日志原始帧；预览产物落在 `DATA_DIR` 下并按现有
   `/api/files/...` 规则暴露。

## 4. 后续验证门槛（实现前必须满足）

- 取得至少一个候选模型的许可确认（A/B 级证据：官方仓库许可证文件 + 版本/日期）。
- 在 M6 32GB 上实测单张/1 分钟 720p 处理的延迟、内存与输出确定性（A 级：命令 + 结果）。
- 证明不会与 ComfyUI/FastMetal/indexTTS2 并发抢占内存（使用 GPU 锁或显式串行）。
- 样本与回归：固定测试素材的掩码前后对比图、参数 JSON 校验、`models.lock` 含对应权重。
- 若采用浏览器 MediaPipe 做预览，关闭 CDN 回退的路径需单独验收。

## 5. 当前决定

- P1-3-2 仅完成评估与设计文档；不修改任何现有 MediaPipe/ComfyUI/parallax 运行路径，
  不下载新模型。
- 后续如需服务端批量抠像/人脸/美体参数，优先按方案 B 以“现有模型 + 白名单下载 +
  `models.lock` + GPU 锁 + 确定性缓存”的最小组合落地。
