import { Controller, Get } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { GpuResourceLockService } from "../common/gpu-resource-lock.service";
import { execFileSync } from "node:child_process";
import { OpencodeClient } from "../llm/opencode.client";
import { detectDeviceProfile } from "../videogen/device-route";

type ReadinessState = "ready" | "degraded" | "unavailable" | "unknown";

interface CapabilityCheck {
  id: string;
  state: ReadinessState;
  requiredFor: string[];
  message?: string;
}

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
    const checkedAt = new Date().toISOString();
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

    const llmConfigured = Boolean(this.opencode.config.apiKey) || Boolean(this.opencode.fallback?.apiKey);
    const capabilities: CapabilityCheck[] = [
      {
        id: "db",
        state: db ? "ready" : "unavailable",
        requiredFor: ["projects", "tasks", "render", "publish", "tts"],
        ...(db ? {} : { message: "数据库不可用，依赖持久化的功能将失败" }),
      },
      {
        id: "ffmpeg",
        state: ffmpeg ? "ready" : "unavailable",
        requiredFor: ["render", "tts", "videogen"],
        ...(ffmpeg ? {} : { message: "FFmpeg 不可用，渲染/合成/音频处理将失败" }),
      },
      {
        id: "llm",
        state: llmConfigured ? "ready" : "degraded",
        requiredFor: ["videogen", "reference", "tts-script"],
        ...(llmConfigured ? {} : { message: "未配置 LLM 凭据，AI 规划/改写能力不可用" }),
      },
      {
        id: "indextts2",
        state: "unknown",
        requiredFor: ["tts"],
        message: "未在健康检查中探测；以实际 TTS 请求结果为准",
      },
      {
        id: "comfyui",
        state: "unknown",
        requiredFor: ["videogen", "image"],
        message: "未在健康检查中探测；以实际 ComfyUI 请求结果为准",
      },
    ];

    const hasUnavailable = capabilities.some((c) => c.state === "unavailable");
    const hasDegraded = capabilities.some((c) => c.state === "degraded");
    const ready = !hasUnavailable;

    return {
      // ok 保持为 liveness（进程可响应）以兼容现有前端；就绪状态看 ready/capabilities。
      ok: true,
      ready,
      status: hasUnavailable ? "degraded" : hasDegraded ? "degraded" : "ready",
      checkedAt,
      app: "[envsitter: DATABASE_URL redacted]-server",
      ffmpeg,
      db,
      dataDir: this.settings.settings.dataDir,
      pluginDir: this.settings.settings.pluginDir,
      device: detectDeviceProfile(),
      capabilities,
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
