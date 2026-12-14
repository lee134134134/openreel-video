import type { McpServerCore } from "../mcp/server.ts";
import type { ToolDeps } from "./common.ts";
import { inspectEnvTool } from "./inspect-env.ts";
import { validateWorkflowTool } from "./validate-workflow.ts";
import { autoInstallDepsTool } from "./auto-install-deps.ts";
import { composeAndRunTool } from "./compose-and-run.ts";
import { saveSkillWorkflowTool } from "./save-skill-workflow.ts";

export function registerComfyTools(server: McpServerCore, deps: ToolDeps): void {
  const tools = [
    inspectEnvTool(deps),
    validateWorkflowTool(deps),
    autoInstallDepsTool(deps),
    composeAndRunTool(deps),
    saveSkillWorkflowTool(deps),
  ];
  for (const tool of tools) server.registerTool(tool);
}
