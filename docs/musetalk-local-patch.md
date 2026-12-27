# MuseTalk 本机补丁记录（非仓库部署）

> 状态：仅记录当前开发机 `/Volumes/HD/ComfyUI` 的本地状态。此补丁不随仓库发布；新机器仍需单独、受控地准备 ComfyUI、依赖和模型。记录日期：2026-12-27。

## 本机位置与边界

- ComfyUI：`/Volumes/HD/ComfyUI`
- 自定义节点：`/Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk`
- 仓库工作流：`apps/server/comfy-workflows/lipsync.json`（无 VHS 节点的 MuseTalkRun → SaveImage）
- 仓库服务接线：`apps/server/src/videogen/comfyui/service.ts`
- `lipsync.json` 和服务接线属于仓库修改；下述节点补丁、依赖和模型属于本机外部状态。

## 本机补丁摘要

节点目录当前 Git 状态曾显示以下修改：

- `musetalk/utils/preprocessing.py`：mmpose/DWPose 改为可选路径；不可用时使用 face-detection bbox fallback。
- `musetalk/utils/face_parsing/__init__.py`：设备默认 CPU（支持 `MUSETALK_DEVICE` 覆盖），checkpoint 加载指定 `map_location` 并兼容 `weights_only`。
- `musetalk/utils/face_parsing/resnet.py`：旧 checkpoint 的 `torch.load` 增加 CPU 映射及 `weights_only` 兼容。
- `musetalk/utils/blending.py`：FaceParsing 延迟初始化；清理调试图落盘。
- `musetalk/models/unet.py`、`musetalk/models/vae.py`、`nodes.py`：设备选择/权重加载兼容本机 CPU 路径；VAE 增加普通权重加载 fallback。

补丁版本的导入验证证据：ComfyUI 启动日志记录 `ComfyUI-MuseTalk` 节点加载，`/object_info/MuseTalkRun` 返回节点信息。30 秒本机样片通过机械检查（视频 30 秒、512×512、25fps、750 帧；有音轨）；口型自然度未人工验收，且 bbox fallback 可能弱于 DWPose。

## 本机备份与恢复注意

已确认节点目录存在 `*.bak_p2_lipsync` 备份，至少覆盖 `preprocessing.py`、`face_parsing/__init__.py`、`blending.py`、`unet.py`、`vae.py`。不要假定所有修改文件都有该命名备份；尤其 `resnet.py`、`nodes.py` 的原始状态需先检查节点 Git 历史/差异。

**不要直接批量覆盖或 `git restore`**：这会丢弃节点目录中的本地改动。若要回滚，先在节点目录保存完整差异和当前文件副本，核实每个目标的备份/来源后，再逐文件恢复并重启 ComfyUI；恢复操作本次没有执行。

只读核查示例：

```bash
git -C /Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk status --short
git -C /Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk diff -- musetalk nodes.py
find /Volumes/HD/ComfyUI/custom_nodes/ComfyUI-MuseTalk -name '*.bak_p2_lipsync' -print
```

## 依赖/模型状态记录

已知本机 ComfyUI venv 曾安装 `diffusers==0.30.2`、`chumpy==0.70`、`mmengine==0.10.7`、`mmpose==1.3.2`（`--no-deps`）、`mmcv-lite==2.2.0`、`pydub==0.25.1`、`audioop-lts==0.2.1`。`xtcocotools` 未成功安装；当前 bbox fallback 不依赖它。MuseTalk、DWPose、VAE、face-parsing、Whisper tiny 和 SFD 权重曾在本机路径核验存在。此处仅是历史状态，不保证当前文件未被人工更改。

不在本文提供非白名单下载/安装命令。新增安装或模型下载须走项目允许流程并遵守用户确认要求；ComfyUI/FastMetal/indexTTS2 使用共享 GPU 锁，重型任务串行。
