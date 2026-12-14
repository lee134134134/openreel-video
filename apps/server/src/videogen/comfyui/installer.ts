import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { SettingsService } from "../../config/settings.module";
import { ComfyUiService } from "./service";
import { ComfyUiEnvironmentService, type ComfyEnvironment } from "./environment";

/**
 * Controlled custom-node installation for the local ComfyUI.
 *
 * Safety model:
 * - only sources listed in `<dataDir>/comfyui-node-sources.json` are eligible
 *   (the file is the whitelist; COMFYUI_INSTALL_ALLOWLIST can narrow it further)
 * - a plan is dry-run first and must be confirmed with a one-time token
 * - existing directories are never touched, and only directories created by
 *   this run are removed on rollback
 * - after installing, the running ComfyUI must stay healthy or the run rolls back
 */
export interface ComfyNodeSource {
  name: string;
  repo: string;
  ref?: string;
  nodeClasses: string[];
}

export interface ComfyInstallEntry {
  nodeClass: string;
  action: "install" | "skip" | "blocked";
  reason: string;
  source?: ComfyNodeSource;
  targetDir?: string;
}

export interface ComfyInstallPlan {
  id: string;
  createdAt: string;
  confirmationToken: string;
  executable: boolean;
  environment: Pick<ComfyEnvironment, "baseUrl" | "reachable" | "customNodesDir" | "writable" | "nodeCount">;
  missingNodeClasses: string[];
  entries: ComfyInstallEntry[];
}

export interface ComfyInstallReport {
  planId: string;
  logFile: string;
  installed: Array<{ nodeClass: string; dir: string }>;
  skipped: string[];
  failed: Array<{ nodeClass: string; error: string }>;
  rolledBack: string[];
  restartRequired: boolean;
}

const ALLOWED_REPO = /^(https:\/\/|git@|ssh:\/\/)/;
const PLAN_TTL_MS = 5 * 60_000;

/** Node class names referenced by an API-format workflow JSON. */
export function workflowNodeClasses(raw: unknown): string[] {
  const graph = (raw && typeof raw === "object" ? raw : {}) as Record<string, { class_type?: unknown }>;
  const classes = Object.values(graph)
    .map((node) => (node && typeof node === "object" ? String(node.class_type ?? "").trim() : ""))
    .filter(Boolean);
  return [...new Set(classes)].sort();
}

@Injectable()
export class ComfyUiInstallerService {
  private readonly logger = new Logger(ComfyUiInstallerService.name);
  private readonly plans = new Map<string, { plan: ComfyInstallPlan; expiresAt: number }>();

  constructor(
    private readonly settings: SettingsService,
    private readonly comfy: ComfyUiService,
    private readonly environment: ComfyUiEnvironmentService,
  ) {}

  sourcesFile(): string {
    return path.join(this.settings.settings.dataDir, "comfyui-node-sources.json");
  }

  loadSources(): ComfyNodeSource[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.sourcesFile(), "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((item) => {
        const source = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const name = String(source.name ?? "").trim();
        const repo = String(source.repo ?? "").trim();
        if (!name || !ALLOWED_REPO.test(repo)) return [];
        return [{
          name,
          repo,
          ref: String(source.ref ?? "").trim() || undefined,
          nodeClasses: Array.isArray(source.nodeClasses) ? source.nodeClasses.map(String).filter(Boolean) : [],
        }];
      });
    } catch {
      return [];
    }
  }

  /** Dry run: what would be installed, skipped or blocked, plus a one-time token. */
  async plan(input: { nodeClasses?: string[]; workflowFile?: string }): Promise<ComfyInstallPlan> {
    const environment = await this.environment.probe();
    const installed = new Set(environment.nodeClasses);
    const required = new Set((input.nodeClasses ?? []).map(String).map((name) => name.trim()).filter(Boolean));
    if (input.workflowFile) {
      const workflow = JSON.parse(fs.readFileSync(path.resolve(input.workflowFile), "utf8")) as unknown;
      for (const nodeClass of workflowNodeClasses(workflow)) {
        if (!installed.has(nodeClass)) required.add(nodeClass);
      }
    }

    const sources = this.loadSources();
    const allowlist = String(process.env.COMFYUI_INSTALL_ALLOWLIST ?? "")
      .split(",")
      .map((prefix) => prefix.trim())
      .filter(Boolean);

    const entries: ComfyInstallEntry[] = [...required].sort().map((nodeClass) => {
      if (installed.has(nodeClass)) return { nodeClass, action: "skip", reason: "节点已安装" };
      const source = sources.find((candidate) => candidate.nodeClasses.includes(nodeClass));
      if (!source) return { nodeClass, action: "blocked", reason: `没有配置安装源（${this.sourcesFile()}）` };
      if (allowlist.length && !allowlist.some((prefix) => source.repo.startsWith(prefix))) {
        return { nodeClass, action: "blocked", reason: "安装源不在白名单（COMFYUI_INSTALL_ALLOWLIST）" };
      }
      if (!environment.customNodesDir) return { nodeClass, action: "blocked", reason: "未找到 ComfyUI 目录，请设置 COMFYUI_DIR" };
      if (!environment.writable) return { nodeClass, action: "blocked", reason: "custom_nodes 目录不可写" };
      return {
        nodeClass,
        action: "install",
        reason: "待安装",
        source,
        targetDir: path.join(environment.customNodesDir, source.name),
      };
    });

    const plan: ComfyInstallPlan = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      confirmationToken: crypto.randomBytes(16).toString("hex"),
      executable: entries.some((entry) => entry.action === "install"),
      environment: {
        baseUrl: environment.baseUrl,
        reachable: environment.reachable,
        customNodesDir: environment.customNodesDir,
        writable: environment.writable,
        nodeCount: environment.nodeCount,
      },
      missingNodeClasses: entries.filter((entry) => entry.action !== "skip").map((entry) => entry.nodeClass),
      entries,
    };
    this.plans.set(plan.id, { plan, expiresAt: Date.now() + PLAN_TTL_MS });
    return plan;
  }

  /** Execute a confirmed plan. Consumes the plan even when it fails. */
  async execute(input: { planId: string; confirmationToken: string }): Promise<ComfyInstallReport> {
    const stored = this.plans.get(input.planId);
    if (!stored || stored.expiresAt < Date.now()) {
      this.plans.delete(input.planId);
      throw new Error("安装计划不存在或已过期，请重新生成");
    }
    if (!input.confirmationToken || input.confirmationToken !== stored.plan.confirmationToken) {
      throw new ForbiddenException("确认令牌不匹配");
    }
    this.plans.delete(input.planId);

    const logFile = path.join(this.settings.settings.dataDir, "logs", `comfyui-install-${stored.plan.id.slice(0, 8)}.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const log = (line: string): void => {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`);
    };
    log(`plan ${stored.plan.id} entries=${JSON.stringify(stored.plan.entries.map((entry) => [entry.nodeClass, entry.action]))}`);

    const installed: ComfyInstallReport["installed"] = [];
    const skipped: string[] = [];
    const failed: ComfyInstallReport["failed"] = [];
    for (const entry of stored.plan.entries) {
      if (entry.action !== "install" || !entry.source || !entry.targetDir) {
        skipped.push(entry.nodeClass);
        continue;
      }
      if (fs.existsSync(entry.targetDir)) {
        log(`skip ${entry.nodeClass}: ${entry.targetDir} 已存在（不覆盖用户节点）`);
        skipped.push(entry.nodeClass);
        continue;
      }
      try {
        log(`install ${entry.nodeClass} <- ${entry.source.repo} (${entry.targetDir})`);
        await this.clone(entry.source, entry.targetDir, log);
        installed.push({ nodeClass: entry.nodeClass, dir: entry.targetDir });
      } catch (err) {
        const message = String((err as Error)?.message ?? err);
        log(`failed ${entry.nodeClass}: ${message}`);
        // Remove only the partial clone this run created.
        fs.rmSync(entry.targetDir, { recursive: true, force: true });
        failed.push({ nodeClass: entry.nodeClass, error: message });
      }
    }

    let rolledBack: string[] = [];
    const restartRequired = installed.length > 0;
    if (installed.length && stored.plan.environment.reachable) {
      // The running process is still the old one; this only verifies that the
      // install did not break a healthy instance. New nodes load on restart.
      const healthy = await this.comfy.isAvailable();
      if (!healthy) {
        rolledBack = installed.map((entry) => entry.dir);
        for (const dir of rolledBack) fs.rmSync(dir, { recursive: true, force: true });
        log(`health check failed; rolled back ${rolledBack.length} directory(ies)`);
      }
    }
    if (restartRequired && !rolledBack.length) log("restart ComfyUI to load the new nodes");
    this.logger.log(`ComfyUI 安装完成: installed=${installed.length} failed=${failed.length} rolledBack=${rolledBack.length}`);
    return { planId: stored.plan.id, logFile, installed, skipped, failed, rolledBack, restartRequired };
  }

  private clone(source: ComfyNodeSource, targetDir: string, log: (line: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      const git = process.env.COMFYUI_GIT_BIN || "git";
      const args = ["clone", "--depth", "1"];
      if (source.ref) args.push("--branch", source.ref);
      args.push(source.repo, targetDir);
      const child = spawn(git, args, { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
      child.stdout.on("data", (chunk: Buffer) => log(chunk.toString().trim()));
      child.stderr.on("data", (chunk: Buffer) => log(chunk.toString().trim()));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`无法启动 ${git}: ${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`${git} clone 退出码 ${code}`));
      });
    });
  }
}
