import { execFileSync } from "node:child_process";
import * as os from "node:os";

/**
 * Hardware auto-detection and video routing.
 *
 * The same codebase runs on two very different machines:
 * - Intel Mac (dev machine): legacy route, no local real-video diffusion
 *   (ComfyUI CPU video is far too slow). Stills + 2.5D/frame-sequence + TTS +
 *   FFmpeg still work.
 * - Apple Silicon >= 30GB (M6 32GB target): local ComfyUI route. Keyframes
 *   and review-cut video both come from the local ComfyUI stack (LTX-Video 2B
 *   I2V/FLF2V) for controlled, high-consistency output; 720p only after
 *   reviewed upscale. FastMetal stays available only as an explicit override.
 *
 * `VIDEOGEN_ROUTE` can override detection:
 *   auto (default) | legacy | comfyui | fastmetal
 */
export type DeviceRoute = "legacy" | "fastmetal" | "comfyui";
export type RealVideoEngine = "fastmetal" | "comfyui";

export interface DeviceProfile {
  id: string;
  label: string;
  platform: NodeJS.Platform;
  arch: string;
  memoryGb: number;
  chip?: string;
  route: DeviceRoute;
  /** True when local real AI video generation (not still/2.5D) is enabled. */
  realVideo: boolean;
  /** Enabled real-video engines in priority order. */
  videoEngines: RealVideoEngine[];
  reason: string;
}

export interface DetectDeviceOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  totalMemBytes?: number;
  chip?: string;
  env?: Record<string, string | undefined>;
}

/** Below this unified memory FastMetal-5B-QAD (~19.5GB weights) does not fit safely. */
export const MIN_FASTMETAL_MEMORY_GB = 30;
const BYTES_PER_GIB = 1024 ** 3;

let chipCache: { platform: NodeJS.Platform; value?: string } | undefined;

/** macOS CPU/SoC name, e.g. `Apple M6` or `Intel(R) Core(TM) i5-...`. */
export function detectChip(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "darwin") return undefined;
  if (chipCache?.platform === platform) return chipCache.value;
  let value: string | undefined;
  try {
    const out = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) value = out;
  } catch {
    value = undefined;
  }
  chipCache = { platform, value };
  return value;
}

function roundGb(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round((bytes / BYTES_PER_GIB) * 10) / 10;
}

function routeOverride(env: Record<string, string | undefined>): DeviceRoute | undefined {
  const raw = String(env.VIDEOGEN_ROUTE ?? "").trim().toLowerCase();
  if (!raw || raw === "auto") return undefined;
  if (raw === "legacy" || raw === "old") return "legacy";
  if (raw === "fastmetal" || raw === "new") return "fastmetal";
  if (raw === "comfyui" || raw === "comfy") return "comfyui";
  return undefined;
}

/** Pure profile resolution; tests can inject platform/arch/memory/chip/env. */
export function resolveDeviceProfile(options: DetectDeviceOptions = {}): DeviceProfile {
  const env = options.env ?? process.env;
  const platform = options.platform ?? os.platform();
  const arch = options.arch ?? os.arch();
  const totalMemBytes = options.totalMemBytes ?? os.totalmem();
  const memoryGb = roundGb(totalMemBytes);
  const chip = options.chip ?? detectChip(platform);
  const base = { platform, arch, memoryGb, ...(chip ? { chip } : {}) };

  const forced = routeOverride(env);
  if (forced === "legacy") {
    return {
      ...base,
      id: "legacy-forced",
      label: "强制旧方案（跳过本地真视频扩散）",
      route: "legacy",
      realVideo: false,
      videoEngines: [],
      reason: "VIDEOGEN_ROUTE=legacy：仅静帧/2.5D/补帧与显式外部网关，不调用本地视频扩散模型",
    };
  }
  if (forced === "comfyui") {
    return {
      ...base,
      id: "comfyui-forced",
      label: "本地 ComfyUI 视频链路（LTX-Video 2B I2V/FLF2V）",
      route: "comfyui",
      realVideo: true,
      videoEngines: ["comfyui"],
      reason: "VIDEOGEN_ROUTE=comfyui：使用本地 ComfyUI 关键帧 + LTX-Video 2B 生成视频（I2V/FLF2V）",
    };
  }
  if (forced === "fastmetal") {
    return {
      ...base,
      id: "fastmetal-forced",
      label: "强制新方案（FastMetal T2V → ComfyUI 兜底）",
      route: "fastmetal",
      realVideo: true,
      videoEngines: ["fastmetal", "comfyui"],
      reason: "VIDEOGEN_ROUTE=fastmetal：FastMetal 优先，失败回退 ComfyUI（需 Apple Silicon 才能跑 FastMetal）",
    };
  }

  if (platform === "darwin" && arch === "arm64" && memoryGb >= MIN_FASTMETAL_MEMORY_GB) {
    const isM6 = /Apple\s*M6/i.test(chip ?? "");
    return {
      ...base,
      id: isM6 ? "m6-32gb" : "apple-silicon-32gb",
      label: `${isM6 ? "Mac mini M6 32GB" : "Apple Silicon 32GB+"} · 本地 ComfyUI 链路（LTX-Video 2B I2V/FLF2V）`,
      route: "comfyui",
      realVideo: true,
      videoEngines: ["comfyui"],
      reason: `${chip ?? "Apple Silicon"} / ${memoryGb}GB：默认使用本地 ComfyUI 关键帧 + LTX-Video 2B 文生视频（I2V/FLF2V），480p 审片后 upscale 720p；FastMetal 仅显式 VIDEOGEN_ROUTE=fastmetal 启用`,
    };
  }

  if (platform === "darwin" && arch === "x64") {
    return {
      ...base,
      id: "intel-mac",
      label: "Intel Mac · 现有方案（不做本地真视频扩散）",
      route: "legacy",
      realVideo: false,
      videoEngines: [],
      reason: "Intel x64 不支持 MLX/FastMetal；自动走 legacy 路由，跳过本地 ComfyUI 视频扩散，保留静帧/2.5D/补帧与外部显式网关",
    };
  }

  if (platform === "darwin" && arch === "arm64") {
    return {
      ...base,
      id: "apple-silicon-legacy",
      label: `Apple Silicon ${memoryGb}GB · 现有 ComfyUI 方案（内存不足 ${MIN_FASTMETAL_MEMORY_GB}GB，不启用 FastMetal）`,
      route: "comfyui",
      realVideo: true,
      videoEngines: ["comfyui"],
      reason: `统一内存 ${memoryGb}GB < ${MIN_FASTMETAL_MEMORY_GB}GB，不适合约 19.5GB 的 FastMetal 权重；保留 ComfyUI 视频链路`,
    };
  }

  return {
    ...base,
    id: `${platform}-${arch}`,
    label: `${platform}/${arch} · 现有 ComfyUI 方案`,
    route: "comfyui",
    realVideo: true,
    videoEngines: ["comfyui"],
    reason: `${platform}/${arch} 非目标机；保持现有 ComfyUI 行为`,
  };
}

/** Runtime detection using the real machine and process.env. */
export function detectDeviceProfile(env: Record<string, string | undefined> = process.env): DeviceProfile {
  return resolveDeviceProfile({ env });
}
