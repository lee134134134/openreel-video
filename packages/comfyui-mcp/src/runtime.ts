import { loadConfig, type ComfyMcpConfig } from "./config.ts";
import { ComfyHttpClient } from "./comfy/client.ts";
import { McpServerCore } from "./mcp/server.ts";
import { registerComfyTools } from "./tools/register.ts";
import { createLogger } from "./util/log.ts";

export interface ComfyRuntime {
  config: ComfyMcpConfig;
  client: ComfyHttpClient;
  server: McpServerCore;
}

export const SERVER_NAME = "comfyui-mcp";
export const SERVER_VERSION = "0.1.0";

const INSTRUCTIONS = [
  "ComfyUI 自主编排服务。标准闭环：",
  "1) comfy_inspect_env 了解环境；",
  "2) 优先用模板而不是从零画节点：M6 默认仅 storyboard-first-frame 可用；storyboard-character-consistency（缺 ControlNet/OpenPose）与 storyboard-upscale-detail（upscale_models 为空）已在 index.json 标记不可用并会显式拒绝，需先补齐依赖；",
  "3) comfy_validate_workflow 校验节点与模型；",
  "4) 缺依赖时把清单交给 comfy_auto_install_deps 自动安装/下载并等待重启；",
  "5) comfy_compose_and_run 执行（内部自动获取全局 GPU 锁，避免与 FastMetal/indexTTS2 抢内存）；",
  "6) 新跑通的工作流用 comfy_save_skill_workflow 沉淀。",
].join("\n");

/** Assemble config + client + MCP core. Transport is chosen by the caller. */
export function createComfyRuntime(config: ComfyMcpConfig = loadConfig()): ComfyRuntime {
  const log = createLogger("comfyui-mcp");
  const client = new ComfyHttpClient({
    baseUrl: config.baseUrl,
    requestTimeoutMs: config.requestTimeoutMs,
    pollIntervalMs: config.pollIntervalMs,
  });
  const server = new McpServerCore({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    instructions: INSTRUCTIONS,
  });
  registerComfyTools(server, { config, client, log });
  return { config, client, server };
}

// Re-export the reusable pieces so the NestJS backend or scripts can import
// the same validation/installation logic without going through MCP.
export { validateWorkflow, parseWorkflow, workflowNodeClasses, workflowModelRefs } from "./comfy/validate.ts";
export { scanModels, findInstalledModel, inferModelCategory } from "./comfy/models.ts";
export { findNodePack, loadNodeRegistry, BUILTIN_NODE_PACKS } from "./comfy/node-registry.ts";
export { CustomNodeInstaller } from "./comfy/installer.ts";
export { ModelDownloader, resolveDownloadUrl, applyHfMirror } from "./comfy/downloader.ts";
export { ComfyRestarter } from "./comfy/restart.ts";
export { acquireGpuLock, withGpuLock, gpuLockStatus } from "./gpu/lock.ts";
export { fillTemplate, loadTemplate, loadTemplateDefaults, listTemplates, saveSkillWorkflow } from "./comfy/templates.ts";
export { ComfyHttpClient } from "./comfy/client.ts";
