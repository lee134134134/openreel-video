import { Controller, Get } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { execFileSync } from "node:child_process";
import { OpencodeClient } from "../llm/opencode.client";
import { detectDeviceProfile } from "../videogen/device-route";

@Controller("health")
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly settings: SettingsService,
    private readonly opencode: OpencodeClient,
    private readonly gpuResourceLock: GpuResourceLockService,
  ) {}

  @Get("gpu-lock")
  gpuLock(): unknown {
    return this.gpuResourceLock.status();
  }

  @Get()
  async health(): Promise<Record<string, unknown>> {
    let ffmpeg = false;
    try {
      execFileSync(this.settings.settings.ffmpegPath, ["-version"], { timeout: 5000, stdio: "pipe" });
      ffmpeg = true;
    } catch {
      ffmpeg = false;
    }
    let db = false;
    try {
      await this.db.get("SELECT 1");
      db = true;
    } catch {
      db = false;
    }
    return {
      ok: true,
      app: "openreel-server",
      ffmpeg,
      db,
      dataDir: this.settings.settings.dataDir,
      pluginDir: this.settings.settings.pluginDir,
      device: detectDeviceProfile(),
      llm: {
        baseUrl: this.opencode.config.baseUrl,
        model: this.opencode.config.model,
        keyConfigured: Boolean(this.opencode.config.apiKey),
        fallback: this.opencode.fallback
          ? {
              baseUrl: this.opencode.fallback.baseUrl,
              model: this.opencode.fallback.model,
              keyConfigured: Boolean(this.opencode.fallback.apiKey),
            }
          : null,
      },
    };
  }
}
