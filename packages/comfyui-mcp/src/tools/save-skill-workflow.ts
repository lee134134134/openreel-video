import type { McpTool } from "../mcp/server.ts";
import { saveSkillWorkflow } from "../comfy/templates.ts";
import { bool, str } from "../util/json.ts";
import type { ToolDeps } from "./common.ts";

export function saveSkillWorkflowTool(deps: ToolDeps): McpTool {
  const { config } = deps;
  return {
    name: "comfy_save_skill_workflow",
    description:
      "把一套已经成功跑通的工作流沉淀为技能模板（JSON + 适用场景描述写入 index.json）。下次可直接用 template 名称调用 comfy_compose_and_run，实现越用越聪明。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "模板名（字母/数字/._-），如 storyboard-closeup-ipadapter" },
        description: { type: "string", description: "适用场景描述，写清楚什么时候该用它" },
        workflow: { type: "object", description: "API 格式工作流对象（也接受 JSON 字符串）" },
        tags: { type: "array", items: { type: "string" }, description: "检索标签，如 [\"分镜\",\"角色一致性\"]" },
        overwrite: { type: "boolean", description: "同名模板已存在时覆盖（默认 false）" },
      },
      required: ["name", "description", "workflow"],
    },
    handler: async (args) => {
      const result = saveSkillWorkflow({
        skillDir: config.skillDir,
        name: str(args.name),
        description: str(args.description),
        workflow: args.workflow,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        overwrite: bool(args.overwrite, false),
      });
      return {
        ok: true,
        ...result,
        hint: `下次可直接调用 comfy_compose_and_run，template=\"${result.name}\"`,
      };
    },
  };
}
