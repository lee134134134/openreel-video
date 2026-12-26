---
name: publish-ximalaya
description: 喜马拉雅创作者平台发布连接器（publish-ximalaya）的操作契约：前置条件、参数、人工确认点与失败处理。
---

# publish-ximalaya — 喜马拉雅创作者平台

## 前置条件
- 已在 OpenReel 插件中心 `publish-ximalaya` 配置有效凭据：Cookie 会话（1&_token）。
- 凭据仅来自插件中心设置/插件状态或服务端环境变量，**不得**写入 prompt、日志或工作流文件。
- 目标成片已通过成片验收（`look_video` / `video-eval`：无白闪、无长静止、响度达标）。
- 运行环境声明权限：net:www.ximalaya.com、net:*.ximalaya.com、fs:project、fs:scratch、env:read、publish:write。

## 参数
- `connectorId`: `publish-ximalaya`
- `title`（必填）、`description`（必填）、`tags?`、`privacy?`（public/private/unlisted/draft）
- 视频/音频来源：`videogenJobId` 或已上传 `uploadId`；可选 `projectId`、`coverPath`、`startTimeISO`。

## 人工确认点
- 上传声音并创建/入库专辑前需人工确认标题、简介、专辑 ID 与草稿/公开发布状态。
- 发布前展示将要提交的标题、简介、标签、隐私状态与目标账号。

## 失败处理
- 凭据缺失/过期：返回插件中心配置提示，不重试登录。
- HTTP 429/5xx：指数退避最多重试 2 次；仍失败则标记 `failed` 并保留平台返回摘要。
- 上传中断：仅从已确认的分片/偏移继续，不重复创建远程稿件。
