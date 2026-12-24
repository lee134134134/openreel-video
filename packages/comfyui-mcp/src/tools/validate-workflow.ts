import type { McpTool } from "../mcp/server.ts";
import { scanModels } from "../comfy/models.ts";
import { validateWorkflow } from "../comfy/validate.ts";
import { findNodePack, type NodePack } from "../comfy/node-registry.ts";
import { findModelSource, loadModelSources, loadTemplateAvailability, resolveWorkflowArgument, templateDirs, type ToolDeps } from "./common.ts";

export function validateWorkflowTool(deps: ToolDeps): McpTool {
  const { config, client } = deps;
  return {
    name: "comfy_validate_workflow",
    description:
      "静态校验 API 格式工作流：对比 ComfyUI /object_info 找出缺失的节点类，对比 models 目录找出缺失的模型文件。返回可直接传给 comfy_auto_install_deps 的清单。",
    inputSchema: {
      type: "object",
      properties: {
        workflow: { type: "object", description: "API 格式工作流对象（也接受 JSON 字符串）" },
        template: { type: "string", description: "或使用已保存的模板名（与 workflow 二选一）" },
        params: { type: "object", description: "模板占位符参数，如 { \"PROMPT\": \"...\", \"WIDTH\": 1024 }" },
      },
    },
    handler: async (args) => {
      const resolved = resolveWorkflowArgument(args, config);
      let objectInfo;
      try {
        objectInfo = await client.objectInfo(0);
      } catch (error) {
        throw new Error(
          `无法获取 ComfyUI /object_info（${String((error as Error)?.message ?? error).slice(0, 200)}）。` +
            "请先启动 ComfyUI 或检查 COMFYUI_BASE_URL",
        );
      }
      const modelIndex = scanModels(config.modelsDir);
      const report = validateWorkflow(resolved.workflow, objectInfo, modelIndex);
      const sources = loadModelSources(config);
      const nodePacks: NodePack[] = [];
      for (const missing of report.missingNodes) {
        const pack = findNodePack(missing.classType);
        if (pack && !nodePacks.some((item) => item.name === pack.name)) nodePacks.push(pack);
      }
      const availability = loadTemplateAvailability(resolved.template, templateDirs(config));
      return {
        ...report,
        template: resolved.template,
        ...(availability ? { availability } : {}),
        nodePacks: nodePacks.map((pack) => ({ name: pack.name, repo: pack.repo, description: pack.description })),
        modelDownloads: report.missingModels.map((missing) => {
          const source = findModelSource(sources, missing.value);
          return {
            ...missing,
            ...(source ? { url: source.url, hfRepo: source.hfRepo, sha256: source.sha256, sizeBytes: source.sizeBytes } : {}),
          };
        }),
        nextStep: report.ok
          ? "依赖齐全：可以调用 comfy_compose_and_run 执行"
          : "把 missingNodes / modelDownloads 传给 comfy_auto_install_deps 自动补齐",
      };
    },
  };
}
