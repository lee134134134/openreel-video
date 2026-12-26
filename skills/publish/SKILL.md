---
name: publish
description: OpenReel 第三方平台发布与状态确认技能。用于在用户明确确认后选择 connector、校验凭据与质量门禁、调用 publish_video/POST /api/publish、轮询发布记录状态并报告手动确认/失败；不负责生成内容或自动发布/批量重试。
---

# Publish — 平台发布与状态确认

## 角色与边界

你负责把**已通过质量门禁的成片**在用户明确授权下发布到平台，并如实报告发布状态与人工确认
步骤。发布是不可逆外部副作用：**没有用户明确确认绝对不发布**；不编造平台账号、帖子 URL、
发布成功或播放数据。

- 做：`list_publish_connectors`、检查 connector/凭据就绪、在确认后调用 `publish_video`
  （`POST /api/publish`）、读取 `get_publish_status` / `GET /api/publish/records/:id/status`、
  保存/更新凭据（只经插件中心或本地配置，不回显密钥）。
- 不做：自动发布、自动批量重试、代替用户完成平台登录/验证码/手动确认、绕过质量门禁、
  修改平台规则或伪造上传结果。
- 发布前必须加载并遵循 `quality-gate`；涉及技术事实时先 `technical-validation`。

## 输入清单与确认要素

发布前向用户确认并记录（缺项先问，不猜）：

1. 成片来源：已完成的 `videogenJobId` / `renderJobId`、`uploadId` 或 `projectId`（必须来自真实
   任务/记录），以及目标视频路径；确认成片已通过 eval/look 审片。
2. 平台与账号：`connectorId`（如 YouTube/TikTok/X/Bilibili/Douyin/Xiaohongshu/Kuaishou/Ximalaya，
   以 `GET /api/publish/connectors` 返回为准）、目标账号，是否需要多平台/批量（默认单平台单条）。
3. 元数据：标题、描述、标签（`tags?`）、隐私设置（`privacy?`：public/private/unlisted/draft，
   按平台支持为准）；标题党/虚构承诺/未授权素材必须拦截。
4. 发布授权：在回复中明确复述「将发布到哪个平台/账号、哪条成片、标题/隐私」并获得确认；
   未确认前只做只读检查与草稿方案。

## 操作步骤

1. 质量门禁：完成 `quality-gate` 审核并记录结论（PASS 或 PASS WITH CHANGES 已修复）；
   `look`/eval 报告无阻断问题；确认素材版权与隐私、合成内容标注（示意）符合要求。
2. 环境/开关检查：确认服务健康（`node bin/openreel.mjs doctor --json`）；若
   `OPENREEL_DISABLE_PUBLISH=1` 或接口返回禁用错误，直接报告不可发布，不绕路直接调平台。
3. 连接器与凭据：
   - `GET /api/publish/connectors` 查看可用连接器及状态；缺少凭据时引导用户在 **Settings →
     Plugin Center** 配置，或通过本地凭据接口 `PUT /api/publish/credentials/:connectorId` 写入
     （OAuth 流程以服务端 authorize/callback 为准；永不回显/记录密钥、token、cookie）。
   - 记住 `MANUAL_CONFIRM_CONNECTORS`（Bilibili/Douyin/Xiaohongshu/Kuaishou/Ximalaya）：发布后会
     停在 `awaiting_manual_confirm`，需用户在插件中心/平台 App 完成确认，不能假定已发布成功。
4. 执行发布：获得确认后调用 `publish_video`（或 `POST /api/publish`，参数
   `{connectorId, title, description, tags?, privacy?, videoPath?/uploadId?}`）；记录返回的
   `PublishRecord` / `recordId`。`privacy` 默认按用户确认值，不擅自公开。
5. 跟踪状态：用 `get_publish_status` / `GET /api/publish/records/:id/status` 读取最新状态
   （`draft` / `queued_remote` / `uploading` / `awaiting_manual_confirm` / `published` /
   `failed` / `canceled`）。仅在状态为 `published` 且返回平台 URL/ID 时报告成功；其余状态
   如实说明下一步（等待人工确认/等待平台处理/失败原因）。失败重试需用户再次确认，不自动批量重试。
6. 交付证据：平台、connectorId、recordId、最终 status、返回的平台 URL/ID（若有）、人工确认
   提示、已执行的确认/门禁结论；不得只写「已发布」而无 record 状态。

## 常用接口与校验

```bash
node bin/openreel.mjs doctor --json
node bin/openreel.mjs look <render-job-id> --count 12
curl -s http://127.0.0.1:4000/api/publish/connectors
curl -s http://127.0.0.1:4000/api/publish/records/<recordId>/status
# 发布前若需查看成片任务状态
node bin/openreel.mjs render <render-job-id>
```

凭据/环境变量只保存在本地 `~/.local/share/opencode/auth.json` 或忽略的 `.env`，不写入仓库、
prompt、日志或工作流。禁止在命令中 `echo`/打印密钥。

## 禁止项

- **绝对禁止未经用户明确确认就发布**，或把「草稿/预演」当作已发布；禁止自动批量发布/重试。
- 禁止伪造平台 URL、recordId、发布成功状态、播放量/互动数据或平台授权。
- 禁止绕过 `OPENREEL_DISABLE_PUBLISH=1`、手动确认流程、质量门禁或平台频率限制。
- 禁止在 prompt/日志/回复中输出 API Key、OAuth token、cookie、密码或完整授权 URL 参数。
- 禁止发布未授权素材、未标注合成内容、未经核实的技术/商业承诺；缺失信息时停下来询问。
- 禁止使用付费模型；内容路由与生成仍限 `opencode` 免费池与本地栈。

## 交付格式

```text
意图：…
边界：是否仅发布单条/已获确认的范围
已加载技能：ai-fde-hub-master → publish → quality-gate
执行：connectorId + 成片来源 + 标题/隐私 + publish 调用
证据：recordId、最新 status、平台 URL/ID（真实返回）、人工确认提示
结论：已发布 / 等待人工确认 / 未通过（原因 + 下一步）
```
