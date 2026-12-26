import * as fs from "node:fs";
import * as path from "node:path";
import type { ComfyMcpConfig } from "../config.ts";
import { createLogger, type Logger } from "../util/log.ts";
import { runProcess } from "../util/proc.ts";
import type { NodePack } from "./node-registry.ts";

export interface InstallNodeOptions {
  dryRun?: boolean;
  cloneTimeoutMs?: number;
  pipTimeoutMs?: number;
}

export interface NodeInstallResult {
  name: string;
  repo: string;
  targetDir: string;
  status: "installed" | "skipped" | "failed" | "planned";
  requirements?: "installed" | "missing" | "failed";
  notes: string[];
  error?: string;
  log: string[];
}

/** Extract the host of an https/ssh git remote (git@github.com:org/repo.git supported). */
export function repoHostname(repo: string): string | undefined {
  const raw = String(repo ?? "").trim();
  if (!raw) return undefined;
  const ssh = raw.match(/^(?:git@|ssh:\/\/)([^/:]+)[:/]/i);
  if (ssh) return ssh[1]?.toLowerCase();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return undefined;
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function assertAllowedRepo(repo: string, allowedHosts: string[]): string {
  const raw = String(repo ?? "").trim();
  if (!raw) throw new Error("安装源为空");
  if (/^http:\/\//i.test(raw)) throw new Error(`拒绝不安全的 http 安装源: ${redactRepo(raw)}`);
  if (!/^(https:\/\/|git@|ssh:\/\/)/i.test(raw)) {
    throw new Error(`拒绝非标准 git 安装源: ${redactRepo(raw)}`);
  }
  const host = repoHostname(raw);
  if (!host) throw new Error(`无法解析安装源主机: ${redactRepo(raw)}`);
  const allowed = allowedHosts.some((item) => host === item.toLowerCase() || host.endsWith(`.${item.toLowerCase()}`));
  if (!allowed) {
    throw new Error(`安装源主机 ${host} 不在白名单（COMFYUI_REPO_ALLOW_HOSTS: ${allowedHosts.join(", ")}）`);
  }
  return host;
}

function redactRepo(repo: string): string {
  return repo.replace(/\/\/[^@/]+@/, "//***@");
}

/**
 * Controlled custom-node installation:
 * - only packs from the trusted registry reach this class (the caller maps
 *   missing class_types to a NodePack),
 * - the repo host must pass the allowlist,
 * - existing directories are never touched,
 * - `pip install -r requirements.txt` runs with the ComfyUI virtualenv,
 * - `install.py` is never executed (arbitrary code), only reported.
 */
export class CustomNodeInstaller {
  private readonly config: ComfyMcpConfig;
  private readonly log: Logger;

  constructor(config: ComfyMcpConfig, log: Logger = createLogger("installer")) {
    this.config = config;
    this.log = log;
  }

  async install(pack: NodePack, options: InstallNodeOptions = {}): Promise<NodeInstallResult> {
    const customNodesDir = this.config.customNodesDir;
    if (!customNodesDir) throw new Error("未找到 ComfyUI 目录：请设置 COMFYUI_DIR 或 COMFYUI_CUSTOM_NODES_DIR");
    assertAllowedRepo(pack.repo, this.config.repoAllowHosts);
    const targetDir = path.join(customNodesDir, pack.name);
    const result: NodeInstallResult = {
      name: pack.name,
      repo: pack.repo,
      targetDir,
      status: "planned",
      notes: [],
      log: [],
    };
    if (fs.existsSync(targetDir)) {
      return { ...result, status: "skipped", notes: ["目标目录已存在，不覆盖用户节点"] };
    }
    if (options.dryRun) {
      return { ...result, status: "planned", notes: [`将 git clone ${pack.repo} -> ${targetDir}`] };
    }

    const capture = (line: string, stream: "stdout" | "stderr"): void => {
      if (result.log.length < 200) result.log.push(`[${stream}] ${line}`);
    };

    fs.mkdirSync(customNodesDir, { recursive: true });
    try {
      this.log(`git clone ${pack.repo} -> ${targetDir}`);
      const clone = await runProcess(
        this.config.gitBin,
        ["clone", "--depth", "1", "--single-branch", ...(pack.ref ? ["--branch", pack.ref] : []), pack.repo, targetDir],
        { timeoutMs: options.cloneTimeoutMs ?? 300_000, onLine: capture },
      );
      if (clone.code !== 0) {
        // Fallback for flaky github.com git transport: download codeload zip.
        const m = pack.repo.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i);
        if (!m) {
          throw new Error(`git clone 退出码 ${clone.code}${clone.timedOut ? "（超时）" : ""}: ${clone.stderr.slice(-500)}`);
        }
        this.log(`git clone failed, falling back to codeload zip for ${pack.repo}`);
        const owner = m[1];
        const repo = m[2];
        const ref = pack.ref || "main";
        const zipPath = path.join(customNodesDir, `${pack.name}.zip`);
        const tmpDir = path.join(customNodesDir, `${pack.name}.__tmp_extract__`);
        fs.rmSync(zipPath, { force: true });
        fs.rmSync(tmpDir, { recursive: true, force: true });
        const url = `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${ref}`;
        const dl = await runProcess(
          "curl",
          ["-L", "--fail", "--retry", "3", "--retry-delay", "2", "-o", zipPath, url],
          { timeoutMs: options.cloneTimeoutMs ?? 300_000, onLine: capture },
        );
        if (dl.code !== 0) {
          // try master branch if main failed and ref not explicit
          if (!pack.ref && ref === "main") {
            const url2 = `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`;
            const dl2 = await runProcess(
              "curl",
              ["-L", "--fail", "--retry", "3", "--retry-delay", "2", "-o", zipPath, url2],
              { timeoutMs: options.cloneTimeoutMs ?? 300_000, onLine: capture },
            );
            if (dl2.code !== 0) {
              throw new Error(`git clone 失败且 codeload zip 也失败: ${(dl2.stderr || dl.stderr || "").slice(-500)}`);
            }
          } else {
            throw new Error(`git clone 失败且 codeload zip 也失败: ${(dl.stderr || "").slice(-500)}`);
          }
        }
        fs.mkdirSync(tmpDir, { recursive: true });
        const uz = await runProcess("unzip", ["-q", "-o", zipPath, "-d", tmpDir], { timeoutMs: 120_000, onLine: capture });
        if (uz.code !== 0) {
          throw new Error(`unzip 失败: ${(uz.stderr || "").slice(-500)}`);
        }
        const entries = fs.readdirSync(tmpDir).filter((n) => !n.startsWith("."));
        const first = entries[0];
        const root = entries.length === 1 && first ? path.join(tmpDir, first) : tmpDir;
        fs.renameSync(root, targetDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(zipPath, { force: true });
        this.log(`installed via codeload zip: ${targetDir}`);
      }

      const requirementFile = path.join(targetDir, "requirements.txt");
      if (!fs.existsSync(requirementFile)) {
        result.requirements = "missing";
      } else {
        this.log(`pip install -r requirements.txt (${targetDir})`);
        const pip = await runProcess(
          this.config.pythonBin,
          ["-m", "pip", "install", "-r", "requirements.txt", "--disable-pip-version-check", "--no-input"],
          {
            cwd: targetDir,
            timeoutMs: options.pipTimeoutMs ?? 900_000,
            env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: "1" },
            onLine: capture,
          },
        );
        if (pip.code !== 0) {
          result.requirements = "failed";
          result.notes.push(`pip install 失败（节点已保留，需手动补依赖）: ${(pip.stderr || pip.stdout).slice(-300)}`);
        } else {
          result.requirements = "installed";
        }
      }

      if (fs.existsSync(path.join(targetDir, "install.py"))) {
        result.notes.push("检测到 install.py：出于安全未执行；如确需请手动运行");
      }
      result.status = result.requirements === "failed" ? "installed" : "installed";
      if (result.requirements === "failed") {
        this.log(`已克隆 ${pack.name}，但依赖安装失败（已保留节点）`);
      } else {
        this.log(`已安装 ${pack.name}`);
      }
      return result;
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      result.status = "failed";
      result.error = message;
      // Remove only the partial clone created by this run (clone itself failed).
      if (!fs.existsSync(path.join(targetDir, ".git"))) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } else {
        result.notes.push("git clone 已完成但后续步骤失败，已保留目录");
      }
      this.log(`安装 ${pack.name} 失败: ${message}`);
      return result;
    }
  }
}
