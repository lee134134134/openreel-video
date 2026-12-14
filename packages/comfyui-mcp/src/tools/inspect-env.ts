import * as fs from "node:fs";
import type { McpTool } from "../mcp/server.ts";
import { scanModels } from "../comfy/models.ts";
import { gpuLockStatus } from "../gpu/lock.ts";
import { bool, obj, str, truncateList } from "../util/json.ts";
import { canWrite, canWritePath, dirExists, type ToolDeps } from "./common.ts";

function listDirs(dir: string | undefined): string[] {
  if (!dir) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "__pycache__")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function devicesFrom(stats: Record<string, unknown>): Array<Record<string, unknown>> {
  const devices = Array.isArray(stats.devices) ? stats.devices : [];
  return devices.slice(0, 4).map((device) => {
    const item = obj(device);
    const total = Number(item.vram_total);
    const free = Number(item.vram_free);
    return {
      name: String(item.name ?? "unknown"),
      type: String(item.type ?? ""),
      vramTotalGB: Number.isFinite(total) ? Math.round((total / 1e9) * 10) / 10 : undefined,
      vramFreeGB: Number.isFinite(free) ? Math.round((free / 1e9) * 10) / 10 : undefined,
    };
  });
}

export function inspectEnvTool(deps: ToolDeps): McpTool {
  const { config, client } = deps;
  return {
    name: "comfy_inspect_env",
    description:
      "探查本地 ComfyUI：可达性/版本/设备、已安装节点数量、custom_nodes 目录、models 各目录的模型文件、GPU 锁状态。安装或下载前先调用。",
    inputSchema: {
      type: "object",
      properties: {
        includeNodes: { type: "boolean", description: "返回已安装节点类名列表（默认 false，仅返回数量）" },
        includeModels: { type: "boolean", description: "扫描模型目录（默认 true）" },
        modelCategory: { type: "string", description: "只扫描某个模型目录，如 checkpoints / loras / controlnet" },
      },
    },
    handler: async (args) => {
      const includeNodes = bool(args.includeNodes, false);
      const includeModels = bool(args.includeModels, true);
      const category = str(args.modelCategory) || undefined;
      const reachable = await client.health();
      const stats: Record<string, unknown> = reachable ? await client.systemStats().catch(() => ({})) : {};
      const system = obj(stats.system);
      let nodeClasses: string[] = [];
      let objectInfoError: string | undefined;
      if (reachable) {
        try {
          nodeClasses = Object.keys(await client.objectInfo(0)).sort();
        } catch (error) {
          objectInfoError = String((error as Error)?.message ?? error).slice(0, 300);
        }
      }
      const customNodes = listDirs(config.customNodesDir);
      const queue = reachable ? await client.queueStatus() : { running: 0, pending: 0 };

      const modelSummary: Record<string, { count: number; files: string[]; truncated: boolean }> = {};
      if (includeModels && config.modelsDir) {
        const index = scanModels(config.modelsDir, { only: category, maxPerCategory: 5_000 });
        for (const [name, files] of Object.entries(index)) {
          const listed = truncateList(files.map((file) => file.relPath), config.maxListedModels);
          modelSummary[name] = { count: listed.total, files: listed.items, truncated: listed.truncated };
        }
      }

      const hints: string[] = [];
      if (!reachable) hints.push(`ComfyUI 不可达：请启动 ComfyUI 或检查 COMFYUI_BASE_URL（当前 ${config.baseUrl}）`);
      if (!config.modelsDir) hints.push("未找到 models 目录：请设置 COMFYUI_DIR 或 COMFYUI_MODELS_DIR");
      if (!config.customNodesDir) hints.push("未找到 custom_nodes 目录：请设置 COMFYUI_DIR");
      if (config.customNodesDir && !canWrite(config.customNodesDir)) hints.push("custom_nodes 目录不可写，自动安装会失败");
      if (!config.restartCommand && !config.pidFile) {
        hints.push("未配置 COMFYUI_RESTART_CMD / COMFYUI_PID_FILE：安装新节点后只能依赖 ComfyUI-Manager 重启");
      }

      return {
        ok: reachable,
        comfyui: {
          baseUrl: config.baseUrl,
          reachable,
          comfyuiVersion: system.comfyui_version ? String(system.comfyui_version) : undefined,
          pythonVersion: system.python_version ? String(system.python_version) : undefined,
          os: system.os ? String(system.os) : undefined,
          devices: devicesFrom(stats),
          queue,
          objectInfoError,
        },
        nodes: {
          count: nodeClasses.length,
          ...(includeNodes ? { classes: nodeClasses } : {}),
        },
        dirs: {
          comfyDir: config.comfyDir,
          customNodesDir: config.customNodesDir,
          customNodesDirExists: dirExists(config.customNodesDir),
          customNodesWritable: canWrite(config.customNodesDir),
          modelsDir: config.modelsDir,
          modelsDirExists: dirExists(config.modelsDir),
          workflowDir: config.workflowDir,
          workflowDirExists: dirExists(config.workflowDir),
          skillDir: config.skillDir,
          outputDir: config.outputDir,
          outputWritable: canWritePath(config.outputDir),
          pythonBin: config.pythonBin,
        },
        customNodes: { count: customNodes.length, names: customNodes },
        models: modelSummary,
        gpuLock: gpuLockStatus(config.gpuLockDir),
        restart: {
          commandConfigured: Boolean(config.restartCommand),
          startCommandConfigured: Boolean(config.startCommand),
          pidFileConfigured: Boolean(config.pidFile),
        },
        hints,
      };
    },
  };
}
