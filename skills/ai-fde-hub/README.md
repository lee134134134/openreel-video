# AI FDE Hub — Agent Skills Pack

本包提供 AI FDE Hub 内容生产与治理体系的初始 Skill 文件。

## 目录

```text
AI_FDE_Hub_Skills/
├── README.md
├── 00-ai-fde-hub-master/
│   └── SKILL.md
├── 01-article-research-writer/
│   └── SKILL.md
├── 02-article-to-spoken-script/
│   └── SKILL.md
├── 03-article-to-video-script/
│   └── SKILL.md
├── 04-content-repurposing/
│   └── SKILL.md
├── 05-technical-validation/
│   └── SKILL.md
└── 06-quality-gate/
    └── SKILL.md
```

## 推荐调用顺序

1. `ai-fde-hub-master`：所有任务的战略总控。
2. `article-research-writer`：研究并生成内容母本/文章。
3. `technical-validation`：技术主张、代码、部署与性能核验（按需，技术内容强烈建议）。
4. `article-to-spoken-script`：从已审核文章生成口播稿。
5. `article-to-video-script`：从已审核文章/口播稿生成剧本、分镜与素材清单。
6. `content-repurposing`：制作平台版本、切片与分发计划。
7. `quality-gate`：发布前审核。

## 使用方式

- 每个文件夹中的 `SKILL.md` 是一个独立 Skill。
- 将对应 Skill 文件夹放入所使用 Agent 工具支持的 skills 目录。
- 不同工具的安装路径和自动发现规则可能不同，请按该工具当前文档配置。
- 每次重要任务都显式调用总控 Skill；如果工具支持全局项目指令，可将总控规则摘要放入项目级指令，并保留本文件作为完整治理规范。
- 专业 Skill 不得覆盖总控 Skill 的战略与安全护栏。

## 重要说明

这是可直接作为初始版本使用的治理与内容工作流模板。上线前建议由项目负责人补充品牌语气指南、视觉规范、目标平台清单、来源白名单、客户案例授权流程、内容审批人和正式发布权限。
