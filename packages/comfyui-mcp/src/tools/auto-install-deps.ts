import type { McpTool } from "../mcp/server.ts";
import { scanModels } from "../comfy/models.ts";
import { validateWorkflow, workflowModelRefs, type MissingModel } from "../comfy/validate.ts";
import {
  findNodePack,
  loadNodeRegistry,
  packsFromManagerMap,
  type NodePack,
} from "../comfy/node-registry.ts";
import { CustomNodeInstaller, type NodeInstallResult } from "../comfy/installer.ts";
import { ModelDownloader, resolveDownloadUrl, type DownloadResult, type ModelSourceSpec } from "../comfy/downloader.ts";
import { ComfyRestarter, type RestartReport } from "../comfy/restart.ts";
import { isRecord } from "../mcp/protocol.ts";
import { bool, num, str, unique } from "../util/json.ts";
import { findModelSource, loadModelSources, resolveWorkflowArgument, type ToolDeps } from "./common.ts";

interface ModelPlan extends ModelSourceSpec {
  origin: "explicit" | "workflow";
  inputName?: string;
  classType?: string;
  nodeId?: string;
}

function parseModelSpec(raw: unknown): ModelSourceSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const filename = str(raw.filename);
  if (!filename) return undefined;
  return {
    filename,
    url: str(raw.url) || undefined,
    hfRepo: str(raw.hfRepo) || str(raw.hf_repo) || undefined,
    directory: str(raw.directory) || undefined,
    sha256: str(raw.sha256) || undefined,
    sizeBytes: num(raw.sizeBytes),
  };
}

function withSource(spec: ModelSourceSpec, sources: ModelSourceSpec[]): ModelSourceSpec {
  if (spec.url || spec.hfRepo) return spec;
  const found = findModelSource(sources, spec.filename);
  if (!found) return spec;
  return { ...found, ...spec, url: spec.url ?? found.url, hfRepo: spec.hfRepo ?? found.hfRepo, sha256: spec.sha256 ?? found.sha256, sizeBytes: spec.sizeBytes ?? found.sizeBytes };
}

function compactNode(result: NodeInstallResult): Record<string, unknown> {
  return {
    name: result.name,
    repo: result.repo,
    targetDir: result.targetDir,
    status: result.status,
    requirements: result.requirements,
    notes: result.notes,
    error: result.error,
    logTail: result.status === "failed" ? result.log.slice(-15) : undefined,
  };
}

export function autoInstallDepsTool(deps: ToolDeps): McpTool {
  const { config, client, log } = deps;
  return {
    name: "comfy_auto_install_deps",
    description:
      "自动补齐 ComfyUI 环境：按白名单 git clone 缺失插件到 custom_nodes 并 pip 安装 requirements，按镜像源下载缺失模型（断点续传+校验），安装插件后重启并等待 ComfyUI 恢复。安装前先 comfy_validate_workflow。",
    inputSchema: {
      type: "object",
      properties: {
        workflow: { type: "object", description: "可选：API 格式工作流，自动推导缺失项" },
        template: { type: "string", description: "可选：已保存模板名，自动推导缺失项" },
        params: { type: "object", description: "模板占位符参数（可选）" },
        missingNodes: { type: "array", items: { type: "string" }, description: "缺失节点类名（来自 comfy_validate_workflow）" },
        missingModels: {
          type: "array",
          description: "缺失模型下载项（来自 comfy_validate_workflow 的 modelDownloads）",
          items: {
            type: "object",
            properties: {
              filename: { type: "string", description: "保存的文件名，如 sd_xl_base_1.0.safetensors" },
              url: { type: "string", description: "直接下载 URL（二选一）" },
              hfRepo: { type: "string", description: "Hugging Face 仓库，如 stabilityai/stable-diffusion-xl-base-1.0（二选一）" },
              directory: { type: "string", description: "models 下的子目录，默认按文件类型推断" },
              sha256: { type: "string", description: "可选 SHA256 校验" },
              sizeBytes: { type: "number", description: "可选文件大小校验" },
            },
            required: ["filename"],
          },
        },
        installNodes: { type: "boolean", description: "安装插件（默认 true）" },
        downloadModels: { type: "boolean", description: "下载模型（默认 true）" },
        restart: { type: "boolean", description: "装完插件后重启 ComfyUI 并等待恢复（默认 true）" },
        dryRun: { type: "boolean", description: "只返回计划，不执行（默认 false）" },
      },
    },
    handler: async (args) => {
      const sources = loadModelSources(config);
      const dryRun = bool(args.dryRun, false);
      const installNodes = bool(args.installNodes, true);
      const downloadModels = bool(args.downloadModels, true);
      const restart = bool(args.restart, true);

      const missingNodes = new Set<string>(
        Array.isArray(args.missingNodes) ? args.missingNodes.map(String).map((item) => item.trim()).filter(Boolean) : [],
      );
      const modelPlans = new Map<string, ModelPlan>();
      const addModel = (spec: ModelSourceSpec, origin: ModelPlan["origin"], extra: Partial<ModelPlan> = {}): void => {
        const merged = withSource(spec, sources);
        const key = `${merged.directory ?? ""}:${merged.filename}`;
        if (!modelPlans.has(key)) modelPlans.set(key, { ...merged, origin, ...extra });
      };
      for (const raw of Array.isArray(args.missingModels) ? args.missingModels : []) {
        const spec = parseModelSpec(raw);
        if (spec) addModel(spec, "explicit");
      }

      if (args.workflow !== undefined || str(args.template)) {
        const resolved = resolveWorkflowArgument(args, config);
        let objectInfo;
        try {
          objectInfo = await client.objectInfo(0);
        } catch {
          objectInfo = undefined;
        }
        if (objectInfo) {
          const report = validateWorkflow(resolved.workflow, objectInfo, scanModels(config.modelsDir));
          for (const missing of report.missingNodes) missingNodes.add(missing.classType);
          for (const missing of report.missingModels) addModelFromMissing(missing, addModel);
        } else {
          for (const ref of workflowModelRefs(resolved.workflow)) {
            addModel(
              { filename: ref.value, directory: ref.category },
              "workflow",
              { inputName: ref.inputName, classType: ref.classType, nodeId: ref.nodeId },
            );
          }
        }
      }

      let packs = loadNodeRegistry(config.nodeRegistryFile);
      if (await client.health()) {
        const mappings = await client.managerNodeMappings();
        if (mappings) packs = [...packs, ...packsFromManagerMap(mappings)];
      }

      const groups = new Map<string, { pack: NodePack; classTypes: string[] }>();
      const blocked: Array<{ classType: string; reason: string }> = [];
      for (const classType of [...missingNodes].sort()) {
        const pack = findNodePack(classType, packs);
        if (!pack) {
          blocked.push({ classType, reason: "未收录到插件映射：请手动安装，或在 COMFYUI_NODE_REGISTRY_FILE 中登记" });
          continue;
        }
        const group = groups.get(pack.name) ?? { pack, classTypes: [] };
        group.classTypes.push(classType);
        groups.set(pack.name, group);
      }

      const plan = {
        nodes: [...groups.values()].map((group) => ({
          name: group.pack.name,
          repo: group.pack.repo,
          classTypes: group.classTypes,
          targetDir: config.customNodesDir ? `${config.customNodesDir}/${group.pack.name}` : undefined,
        })),
        models: [...modelPlans.values()].map((spec) => ({
          filename: spec.filename,
          directory: spec.directory,
          url: spec.url,
          hfRepo: spec.hfRepo,
          sha256: spec.sha256,
          sizeBytes: spec.sizeBytes,
          origin: spec.origin,
          hasSource: Boolean(spec.url || spec.hfRepo),
        })),
        blockedNodes: blocked,
      };
      if (dryRun) {
        return { ok: blocked.length === 0, dryRun: true, ...plan, notes: ["dryRun：未安装、未下载、未重启"] };
      }

      const installer = new CustomNodeInstaller(config, log);
      const nodeResults: NodeInstallResult[] = [];
      if (installNodes) {
        for (const group of groups.values()) nodeResults.push(await installer.install(group.pack));
      }

      const downloader = new ModelDownloader(config, log);
      const modelResults: Array<DownloadResult & { spec: string }> = [];
      if (downloadModels) {
        for (const spec of modelPlans.values()) {
          try {
            resolveDownloadUrl(spec, config.hfEndpoint);
          } catch (error) {
            modelResults.push({
              ok: false,
              filename: spec.filename,
              spec: spec.filename,
              verified: { size: false },
              attempts: 0,
              error: String((error as Error)?.message ?? error),
            });
            continue;
          }
          const result = await downloader.download(spec);
          modelResults.push({ ...result, spec: spec.filename });
        }
      }

      let restartReport: RestartReport | undefined;
      const installedNodes = nodeResults.filter((result) => result.status === "installed");
      if (restart && installedNodes.length) {
        restartReport = await new ComfyRestarter(config, client, log).restart();
      }

      const failedNodes = nodeResults.filter((result) => result.status === "failed");
      const failedModels = modelResults.filter((result) => !result.ok);
      return {
        ok: failedNodes.length === 0 && failedModels.length === 0 && blocked.length === 0,
        dryRun: false,
        nodes: nodeResults.map(compactNode),
        models: modelResults.map((result) => ({
          filename: result.filename,
          ok: result.ok,
          path: result.path,
          bytes: result.bytes,
          resumedFrom: result.resumedFrom,
          verified: result.verified,
          error: result.error,
        })),
        blockedNodes: blocked,
        restart: restartReport,
        notes: unique([
          ...(installNodes ? [] : ["installNodes=false：跳过插件安装"]),
          ...(downloadModels ? [] : ["downloadModels=false：跳过模型下载"]),
          ...(installedNodes.length && !restart ? ["已安装插件但 restart=false：请手动重启 ComfyUI"] : []),
          ...(restartReport && !restartReport.healthy ? ["重启后 ComfyUI 未恢复：请检查启动命令或日志"] : []),
        ]),
      };
    },
  };
}

function addModelFromMissing(
  missing: MissingModel,
  add: (spec: ModelSourceSpec, origin: "workflow", extra: Partial<ModelPlan>) => void,
): void {
  add(
    { filename: missing.value, directory: missing.category },
    "workflow",
    { inputName: missing.inputName, classType: missing.classType, nodeId: missing.nodeId },
  );
}
