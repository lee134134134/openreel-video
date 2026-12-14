import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
export const DEFAULT_SKILL_DIR = path.join(REPO_ROOT, "skills", "comfyui-autonomous");

export interface ComfyMcpConfig {
  baseUrl: string;
  comfyDir?: string;
  customNodesDir?: string;
  modelsDir?: string;
  pythonBin: string;
  gitBin: string;
  workflowDir: string;
  skillDir: string;
  outputDir: string;
  dataDir: string;
  hfEndpoint?: string;
  hfToken?: string;
  modelSourcesFile?: string;
  restartCommand?: string;
  startCommand?: string;
  pidFile?: string;
  restartTimeoutMs: number;
  requestTimeoutMs: number;
  pollIntervalMs: number;
  gpuLockDir: string;
  gpuLockWaitMs: number;
  gpuLockLeaseMs: number;
  gpuLockOwner: string;
  nodeRegistryFile?: string;
  repoAllowHosts: string[];
  downloadAllowHosts: string[];
  maxListedModels: number;
}

function envStr(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function envList(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Minimal .env loader: never overrides variables already present in the environment. */
export function loadDotEnv(file = path.join(REPO_ROOT, ".env")): void {
  if (!fs.existsSync(file)) return;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const existing = process.env[key];
    // `{env:VAR}` substitutions from opencode.json arrive as empty strings;
    // treat those as unset so the project .env still supplies the value.
    if (existing !== undefined && existing !== "") continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function firstExisting(candidates: Array<string | undefined>): string | undefined {
  return candidates.find((candidate): candidate is string => Boolean(candidate) && fs.existsSync(candidate!));
}

export function resolveComfyDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = os.homedir();
  return firstExisting([
    env.COMFYUI_DIR?.trim(),
    path.join(home, "ComfyUI"),
    path.join(home, "comfyui"),
    path.join(home, "Documents", "ComfyUI"),
    path.join(home, "ComfyUI-openreel"),
    "/opt/ComfyUI",
  ]);
}

function resolvePython(comfyDir: string | undefined): string {
  const explicit = envStr("COMFYUI_PYTHON");
  if (explicit) return explicit;
  const candidates = comfyDir
    ? [
        path.join(comfyDir, "venv", "bin", "python"),
        path.join(comfyDir, ".venv", "bin", "python"),
        path.join(comfyDir, "python", "bin", "python3"),
      ]
    : [];
  return firstExisting(candidates) ?? "python3";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ComfyMcpConfig {
  const comfyDir = env.COMFYUI_DIR?.trim() || resolveComfyDir(env);
  const skillDir = env.COMFYUI_SKILL_DIR?.trim() || DEFAULT_SKILL_DIR;
  const dataDir = env.OPENREEL_DATA_DIR?.trim() || path.join(os.homedir(), ".openreel");
  const hostname = os.hostname();
  return {
    baseUrl: (env.COMFYUI_BASE_URL?.trim() || "http://127.0.0.1:8188").replace(/\/+$/, ""),
    comfyDir,
    customNodesDir: env.COMFYUI_CUSTOM_NODES_DIR?.trim() || (comfyDir ? path.join(comfyDir, "custom_nodes") : undefined),
    modelsDir: env.COMFYUI_MODELS_DIR?.trim() || (comfyDir ? path.join(comfyDir, "models") : undefined),
    pythonBin: resolvePython(comfyDir),
    gitBin: env.COMFYUI_GIT_BIN?.trim() || "git",
    workflowDir: env.COMFYUI_WORKFLOW_DIR?.trim() || path.join(skillDir, "workflows"),
    skillDir,
    outputDir: env.COMFYUI_OUTPUT_DIR?.trim() || path.join(dataDir, "comfyui", "outputs"),
    dataDir,
    hfEndpoint: env.HF_ENDPOINT?.trim() || undefined,
    hfToken: env.HF_TOKEN?.trim() || env.HUGGING_FACE_HUB_TOKEN?.trim() || undefined,
    modelSourcesFile: env.COMFYUI_MODEL_SOURCES_FILE?.trim() || path.join(skillDir, "model-sources.json"),
    restartCommand: env.COMFYUI_RESTART_CMD?.trim() || undefined,
    startCommand: env.COMFYUI_START_CMD?.trim() || undefined,
    pidFile: env.COMFYUI_PID_FILE?.trim() || undefined,
    restartTimeoutMs: envInt("COMFYUI_RESTART_TIMEOUT_MS", 180_000, 5_000, 1_800_000),
    requestTimeoutMs: envInt("COMFYUI_REQUEST_TIMEOUT_MS", 120_000, 5_000, 3_600_000),
    pollIntervalMs: envInt("COMFYUI_POLL_INTERVAL_MS", 1_500, 250, 30_000),
    gpuLockDir: env.GPU_LOCK_DIR?.trim() || path.join(dataDir, "gpu-lock"),
    gpuLockWaitMs: envInt("GPU_LOCK_WAIT_MS", 900_000, 1_000, 7_200_000),
    gpuLockLeaseMs: envInt("GPU_LOCK_LEASE_MS", 600_000, 5_000, 7_200_000),
    gpuLockOwner: env.GPU_LOCK_OWNER?.trim() || `comfyui-mcp:${hostname}:${process.pid}`,
    nodeRegistryFile: env.COMFYUI_NODE_REGISTRY_FILE?.trim() || undefined,
    repoAllowHosts: envList("COMFYUI_REPO_ALLOW_HOSTS").length
      ? envList("COMFYUI_REPO_ALLOW_HOSTS")
      : ["github.com", "gitee.com", "gitcode.com", "huggingface.co"],
    downloadAllowHosts: envList("COMFYUI_DOWNLOAD_ALLOW_HOSTS").length
      ? envList("COMFYUI_DOWNLOAD_ALLOW_HOSTS")
      : [
          "huggingface.co",
          "hf-mirror.com",
          // HF's Xet CAS CDN, where both huggingface.co and hf-mirror.com
          // redirect large files (cas-bridge.xethub.hf.co).
          "xethub.hf.co",
          "modelscope.cn",
          "github.com",
          "githubusercontent.com",
          "civitai.com",
        ],
    maxListedModels: envInt("COMFYUI_LISTED_MODELS", 50, 5, 500),
  };
}

/** Ensure a runtime directory exists and return it. */
export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
