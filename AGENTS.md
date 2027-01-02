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

## Skill 插件配置（必须）

- **OpenCode 项目技能源**：`.opencode/skills/<skill-id>/SKILL.md` 共 13 个：AI FDE Hub 7 个（`ai-fde-hub-master`、`article-research-writer`、`article-to-spoken-script`、`article-to-video-script`、`content-repurposing`、`technical-validation`、`quality-gate`）取自 `skills/ai-fde-hub/`，与上游 `AI_FDE_Hub_Skills` 技能包原样一致；原生操作技能 6 个（`editing`、`subtitle`、`render`、`publish`、`digital-human-real`、`documentary-real-video`）取自 `skills/{editing,subtitle,render,publish,digital-human-real,documentary-real-video}/SKILL.md`（`digital-human-real` 为上游 `lonely-dance-lab/digital-human-real-skill`（MIT）的本地化改编；`documentary-real-video` 为极致纪实感 AI 视频提示词规范）。修改后运行 `node scripts/sync-agent-skills.mjs` 同步，CI/提交前用 `node scripts/sync-agent-skills.mjs --check` 校验。
- **工作流路由配置**：`skills/skill-routing.json`。AI 自己按工作流在调用任何执行工具前用 `skill` 工具加载对应技能（始终先 `ai-fde-hub-master`），并把 `已加载技能` 写入任务契约与交付证据。
- **输入/输出控制**：按所加载技能声明的输入清单补全素材/参数，按输出格式、禁止项与门禁（`quality-gate`、`technical-validation`）产出；不得跳过技能直接生成或发布。
- **权限白名单**：`opencode.json` 中 `video-director` 的 `skill` 权限仅允许上述 13 个技能；新增技能时同步权限白名单、`skills/skill-routing.json`、`scripts/sync-agent-skills.mjs` 与 `.opencode/skills/`。
- **路由摘要**：文章 → `article-research-writer`；口播稿/TTS → `article-to-spoken-script`；剧本/视频/文生图 → `article-to-video-script`；极致纪实感定妆照+9:16 随手拍视频提示词 → `documentary-real-video`；数字人出镜表演与首帧规范 → `digital-human-real`；多平台分发 → `content-repurposing`；剪辑/时间线/项目版本 → `editing`；字幕制作/烧录 → `subtitle`；渲染/转码/审片/成片验收 → `render`；平台发布/状态确认 → `publish`；技术核验 → `technical-validation`；发布前门禁 → `quality-gate`。
