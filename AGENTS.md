# Video AI 项目约定

本仓库的视频 AI 工作由总控 agent `video-director` 统一管理，模型固定为 OpenCode 免费模型
（provider `opencode`，默认 `opencode/subq-savant-1.4-free`，即 opencode-go 免费池）。任何 agent 在本仓库执行视频相关任务时，必须遵循
`skills/video-director/SKILL.md` 的契约：

1. **先识别意图**：归类到 视频创作 / 文字转语音 / 口播 / 参考拆解 / 字幕 / 文生图 / 文生视频 /
   ComfyUI 运维。
2. **再定义边界**：本次做/不做、输入输出、分辨率/时长/音色、本地或云端、是否允许安装/下载/发布。
3. **给出验收标准**：3–6 条可验证条件，写明验证方式（命令/API/文件）。
4. **执行后验收**：未通过不得说完成；报告证据（job id、ffprobe、health、eval、文件路径）。

硬约束：

- 只用 `opencode` 的 `*-free` 模型（opencode-go 免费池）；不把 API Key 写进 prompt、日志或工作流。
- ComfyUI / FastMetal / indexTTS2 共用 GPU 锁，重型任务串行；不绕过 `comfy_compose_and_run`。
- 安装/下载走白名单工具（`comfy_auto_install_deps` / `bootstrap.mjs --yes`），
  不手写 `git clone` / `pip install`。
- `LOCAL_ONLY=1` 时禁止云端图像/视频/BGM/TTS 兜底。
- 删除、覆盖、发布、批量重跑、安装数 GB 模型先向用户确认。
- 密钥只放本地 `~/.local/share/opencode/auth.json` 或已忽略的 `.env`，不写入任何仓库文件；
  提交前由 `.githooks/pre-commit` 拦截 `.env` / `auth.json` 与疑似 API key。

关键文档：`docs/local-stack.md`、`docs/server-api.md`、`skills/video-pipeline/skill.md`、
`docs/gpu-resource-lock-protocol.md`。
