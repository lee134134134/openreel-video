import * as fs from "node:fs";
import { spawn } from "node:child_process";
import type { ComfyMcpConfig } from "../config.ts";
import { createLogger, type Logger } from "../util/log.ts";
import { runProcess } from "../util/proc.ts";
import { sleep } from "../util/json.ts";
import type { ComfyHttpClient } from "./client.ts";

export interface RestartReport {
  strategy: "manager" | "command" | "pid" | "none";
  triggered: boolean;
  healthy: boolean;
  waitedMs: number;
  notes: string[];
}

/**
 * Restart ComfyUI after installing nodes and block until `/system_stats`
 * answers again. Strategy order:
 * 1. `COMFYUI_RESTART_CMD` (user-configured, e.g. supervisorctl/launchctl),
 * 2. ComfyUI-Manager `POST /manager/reboot`,
 * 3. `COMFYUI_PID_FILE` + `COMFYUI_START_CMD` (kill then relaunch detached).
 */
export class ComfyRestarter {
  private readonly config: ComfyMcpConfig;
  private readonly client: ComfyHttpClient;
  private readonly log: Logger;

  constructor(config: ComfyMcpConfig, client: ComfyHttpClient, log: Logger = createLogger("restart")) {
    this.config = config;
    this.client = client;
    this.log = log;
  }

  async restart(timeoutMs = this.config.restartTimeoutMs): Promise<RestartReport> {
    const started = Date.now();
    const notes: string[] = [];
    let strategy: RestartReport["strategy"] = "none";
    let triggered = false;

    if (this.config.restartCommand) {
      strategy = "command";
      this.log(`执行 COMFYUI_RESTART_CMD: ${this.config.restartCommand}`);
      const result = await runProcess("sh", ["-c", this.config.restartCommand], { timeoutMs: 60_000 });
      notes.push(`重启命令退出码 ${result.code}`);
      if (result.code !== 0) {
        notes.push((result.stderr || result.stdout).slice(-400));
      } else {
        triggered = true;
      }
    }

    if (!triggered && (await this.client.managerReboot())) {
      strategy = "manager";
      triggered = true;
      notes.push("通过 ComfyUI-Manager /manager/reboot 重启");
    }

    if (!triggered && this.config.pidFile && this.config.startCommand && fs.existsSync(this.config.pidFile)) {
      strategy = "pid";
      const pid = Number(fs.readFileSync(this.config.pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          notes.push(`旧进程 ${pid} 已不存在`);
        }
        const child = spawn("sh", ["-c", this.config.startCommand], { detached: true, stdio: "ignore" });
        child.unref();
        triggered = true;
        notes.push(`已终止 pid ${pid} 并执行 COMFYUI_START_CMD`);
      }
    }

    if (!triggered) {
      const healthy = await this.client.health();
      notes.push(healthy ? "ComfyUI 已在运行，无需重启（未配置重启方式）" : "未配置重启方式，且 ComfyUI 不可达");
      return { strategy: "none", triggered: false, healthy, waitedMs: Date.now() - started, notes };
    }

    // Give the old process a moment to go down, then require two consecutive
    // successful probes so we don't mistake the dying old instance for ready.
    await sleep(2_000);
    const healthy = await this.waitUntilHealthy(timeoutMs);
    return { strategy, triggered, healthy, waitedMs: Date.now() - started, notes };
  }

  async waitUntilHealthy(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let consecutive = 0;
    while (Date.now() < deadline) {
      if (await this.client.health()) {
        consecutive += 1;
        if (consecutive >= 2) return true;
        await sleep(2_000);
      } else {
        consecutive = 0;
        await sleep(2_000);
      }
    }
    return false;
  }
}
