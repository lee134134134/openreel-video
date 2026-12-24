import { Injectable } from "@nestjs/common";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ComfyUiService, inspectLipSyncWorkflow, resolveLipSyncWorkflowFile } from "./service";

/**
 * Read-only probe of the local ComfyUI install before any plugin change:
 * which node classes are loaded, where custom nodes live, whether the
 * directory is writable, and which Python the service runs.
 */
export interface ComfyEnvironment {
  baseUrl?: string;
  configured: boolean;
  reachable: boolean;
  comfyDir?: string;
  customNodesDir?: string;
  customNodes: string[];
  writable: boolean;
  nodeCount: number;
  nodeClasses: string[];
  pythonVersion?: string;
  comfyuiVersion?: string;
  /** Lip-sync workflow that would drive a talking head, and whether it exists. */
  lipSyncWorkflow?: string;
  lipSyncReady: boolean;
  /** Why lip-sync is not ready (placeholder template, missing file/node, ...). */
  lipSyncReason?: string;
  error?: string;
}

/** Explicit COMFYUI_DIR wins, then the usual install locations. */
export function resolveComfyDir(env: Record<string, string | undefined> = process.env): string | undefined {
  const explicit = String(env.COMFYUI_DIR ?? "").trim();
  const home = os.homedir();
  const candidates = [
    explicit,
    path.join(home, "ComfyUI"),
    path.join(home, "comfyui"),
    path.join(home, "Documents", "ComfyUI"),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function readJsonDir(dir: string): string[] {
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

@Injectable()
export class ComfyUiEnvironmentService {
  constructor(private readonly comfy: ComfyUiService) {}

  async probe(): Promise<ComfyEnvironment> {
    const config = this.comfy.config();
    const comfyDir = resolveComfyDir();
    const customNodesDir = String(process.env.COMFYUI_CUSTOM_NODES_DIR ?? "").trim() || (comfyDir ? path.join(comfyDir, "custom_nodes") : undefined);
    const lipSyncWorkflow = resolveLipSyncWorkflowFile(config) || undefined;
    const initialLipSync = inspectLipSyncWorkflow(lipSyncWorkflow ?? "");
    const environment: ComfyEnvironment = {
      baseUrl: config?.baseUrl,
      configured: Boolean(config),
      reachable: false,
      comfyDir,
      customNodesDir,
      customNodes: customNodesDir ? readJsonDir(customNodesDir) : [],
      writable: false,
      nodeCount: 0,
      nodeClasses: [],
      lipSyncWorkflow,
      lipSyncReady: initialLipSync.ready,
      ...(initialLipSync.reason ? { lipSyncReason: initialLipSync.reason } : {}),
    };
    if (customNodesDir) {
      try {
        fs.accessSync(customNodesDir, fs.constants.W_OK);
        environment.writable = true;
      } catch {
        environment.writable = false;
      }
    }
    if (!config) {
      environment.error = "ComfyUI 未启用：请设置 COMFYUI_BASE_URL（默认 http://127.0.0.1:8188）";
      return environment;
    }
    try {
      environment.reachable = await this.comfy.isAvailable();
      const info = await this.comfy.objectInfo(0);
      environment.nodeClasses = Object.keys(info).sort();
      environment.nodeCount = environment.nodeClasses.length;
      const nodeSet = new Set(environment.nodeClasses);
      const lipSync = inspectLipSyncWorkflow(lipSyncWorkflow ?? "", nodeSet);
      environment.lipSyncReady = lipSync.ready;
      if (lipSync.reason) environment.lipSyncReason = lipSync.reason;
      else delete environment.lipSyncReason;
      const stats = await this.systemStats(config.baseUrl);
      environment.pythonVersion = stats.pythonVersion;
      environment.comfyuiVersion = stats.comfyuiVersion;
    } catch (err) {
      environment.error = String((err as Error)?.message ?? err).slice(0, 500);
    }
    return environment;
  }

  /** Best-effort /system_stats: version and Python runtime of the service. */
  private async systemStats(baseUrl: string): Promise<{ pythonVersion?: string; comfyuiVersion?: string }> {
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/system_stats`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) return {};
      const body = (await response.json()) as { system?: { python_version?: string; comfyui_version?: string } };
      return {
        pythonVersion: body.system?.python_version ? String(body.system.python_version) : undefined,
        comfyuiVersion: body.system?.comfyui_version ? String(body.system.comfyui_version) : undefined,
      };
    } catch {
      return {};
    }
  }
}
