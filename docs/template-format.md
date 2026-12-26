# 模板目录规范（Templates）

适用于仓库内置/社区模板 `templates/<id>/`、`scripts/template-pack.mjs` 打包导入，以及 `apps/cloud` 模板上传审核流程。

## 目录结构

```text
templates/<id>/
├── manifest.json       # 必填：元数据（id/标题/版本/画幅/素材来源/许可）
├── template.json       # 必填：Template JSON（id/name/settings/timeline/placeholders…）
├── preview.png         # 必填：PNG 预览图（≤5MB）
└── skills/             # 可选：模板配套技能说明（*.md）
    └── SKILL.md
```

`<id>` 必须匹配 `^[a-z0-9][a-z0-9_-]*$`，不得使用保留前缀 `builtin-`（内置模板 ID 使用 `builtin-`，不可删除）。

## manifest.json

```json
{
  "schemaVersion": 1,
  "id": "seed-openreel-intro",
  "title": "OpenReel 通用开场模板",
  "version": "1.0.0",
  "aspect": "16:9",
  "source": "openreel-templates",
  "license": "MIT",
  "description": "可选说明",
  "category": "youtube",
  "tags": ["intro", "16:9"],
  "author": "OpenReel",
  "preview": "preview.png",
  "skills": ["skills/SKILL.md"],
  "createdAt": "2026-12-26T00:00:00.000Z"
}
```

必填字段：

| 字段 | 说明 |
|---|---|
| `id` | 模板唯一 ID，必须与 `template.json` 的 `id` 相同 |
| `title` | 标题 |
| `version` | 模板版本（如 `1.0.0`） |
| `aspect` | 画幅比例 `宽:高`（如 `16:9`、`9:16`、`1:1`），需与 `template.settings` 一致 |
| `source` | 素材/模板来源（如 `openreel-templates`、`user`） |
| `license` | 许可（如 `MIT`、`CC-BY-4.0`、`user-submitted`） |

可选字段：`schemaVersion`（固定 `1`）、`description`、`category`、`tags`、`author`、`preview`（默认 `preview.png`）、`skills`（声明的 `skills/*.md` 必须在目录中存在）、`createdAt`。

## template.json

与 `@openreel/core` 的 `Template` 类型一致，至少包含 `id`、`name`、`timeline`；建议包含 `settings`（宽/高/帧率/采样率/声道）、`placeholders`、`tags`、`version`、`author`。`template.id` 必须等于 `manifest.id`。

## 打包 / 校验 / 导入

```bash
node scripts/template-pack.mjs validate templates/seed-openreel-intro
node scripts/template-pack.mjs pack templates/seed-openreel-intro --out /tmp/seed.bundle.json
node scripts/template-pack.mjs import /tmp/seed.bundle.json --out-dir /tmp/seed-imported
node scripts/template-pack.mjs smoke templates/seed-openreel-intro
```

Bundle 格式（确定性 JSON，`formatVersion: 1`）：

```json
{
  "formatVersion": 1,
  "manifest": { "...": "manifest.json" },
  "template": { "...": "template.json" },
  "preview": { "filename": "preview.png", "contentType": "image/png", "base64": "..." },
  "skills": [{ "path": "skills/SKILL.md", "content": "..." }]
}
```

## 云端审核与发布流程（apps/cloud）

上传通过 `POST /templates`（JSON bundle 或旧的裸 Template JSON），必须带创作者身份头（沿用现有认证 shim）：

- `X-User-Id` / `Authorization: Bearer <userId>`
- `X-Creator-Id`（可省略，默认等于 userId）
- `X-Creator-Handle`

生命周期：`draft` → `reviewed` → `published`。

| 接口 | 说明 |
|---|---|
| `POST /templates` | 上传模板，初始状态 `draft`；校验 manifest/template/preview；重复 ID 返回 409 |
| `GET /templates` | 公开仅返回 `published`（旧数据无 `status` 视为 published）；`?status=draft\|reviewed&mine=1` 返回当前创作者自己的草稿/审核记录 |
| `GET /templates/:id` | 仅 `published` 公开；草稿仅创建者或审核者（`X-Reviewer`）可见 |
| `GET /templates/:id/preview` | 返回 R2 中的 PNG 预览图（草稿仅创建者/审核者可见） |
| `GET /templates/scriptable`、`/templates/scriptable/:id` | 已发布模板（供 Web 模板库使用） |
| `POST /templates/:id/review` | 需 `X-Reviewer` 头；body `{ "decision": "approve" \| "reject", "note": "..." }`；`draft` approve → `reviewed`，reject 退回 `draft` 并记录审核人/时间/备注 |
| `POST /templates/:id/publish` | 需 `X-Reviewer` 头；仅 `reviewed` → `published`，其他状态返回 409 |
| `DELETE /templates/:id` | 需创建者身份且为模板所有者；`builtin-` 前缀返回 403；同时删除预览与技能文件 |

R2 存储键：模板记录 `<id>.json`，预览 `previews/<id>.png`，技能 `template-skills/<id>/<relative-path>`。

Web 端 `TemplateCloudService.uploadTemplate()` 发送 bundle（由 `buildTemplateManifest`/`buildTemplateBundle` 从 Template 派生 manifest，`preview: null` 表示待补预览）；`SaveTemplateDialog` 上传到云端后为 `draft`，经审核发布后才会出现在公开模板库。Web 端会在 `localStorage` 持久化匿名云身份（`openreel.cloud.identity`）并附带 `X-User-Id`/`X-Creator-Id`/`X-Creator-Handle`。

## 禁止项

- 不要在仓库模板中引用绝对家目录路径、密钥或未授权素材。
- 不要绕过 manifest 校验或修改已发布模板 ID；修改模板时提升 `version` 并使用新 bundle。
- `preview.png` 必须是 PNG；社区上传不得伪造 `source`/`license`。
