#!/usr/bin/env node
/**
 * 月度环境巡检（只读）：磁盘、模型缓存、服务版本/健康、外部源可达性。
 * 不安装、不下载、不修改任何东西。
 *
 * 用法:
 *   node skills/video-pipeline/scripts/monthly-check.mjs
 *   node skills/video-pipeline/scripts/monthly-check.mjs --json
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadRepoEnv, REPO_ROOT } from "./env.mjs";

loadRepoEnv(REPO_ROOT);
const args = new Set(process.argv.slice(2));

async function getJson(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    try {
      return { ok: res.ok, status: res.status, json: JSON.parse(text) };
    } catch {
      return { ok: res.ok, status: res.status, json: null };
    }
  } catch (error) {
    return { ok: false, status: 0, error: error?.cause?.code ?? error?.message ?? String(error) };
  }
}

function dirSizeMb(dir) {
  try {
    if (!fs.existsSync(dir)) return null;
    const out = execFileSync("du", ["-sk", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const kb = Number(out.trim().split(/\s+/)[0]);
    return Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : null;
  } catch {
    return null;
  }
}

function freeGb(dir) {
  try {
    const stat = fs.statfsSync(dir);
    return Math.round(((stat.bavail * stat.bsize) / 1024 ** 3) * 10) / 10;
  } catch {
    return null;
  }
}

async function main() {
  const comfyDir = process.env.COMFYUI_DIR || path.join("/Volumes/HD", "ComfyUI");
  const fastmetalHome = process.env.FASTMETAL_HOME || "/Volumes/HD/FastMetal";
  const [comfy, fastmetal, api, tts] = await Promise.all([
    getJson(`${process.env.COMFYUI_BASE_URL || "http://127.0.0.1:8188"}/system_stats`),
    getJson(`${process.env.FASTMETAL_BASE_URL || "http://127.0.0.1:8766"}/api/status`),
    getJson(`http://127.0.0.1:${process.env.PORT || 4000}/api/health`),
    getJson(`${process.env.INDEXTTS2_URL || "http://127.0.0.1:8787"}/health`),
  ]);
  const sources = {};
  for (const [name, url] of [
    ["hf-mirror", "https://hf-mirror.com/"],
    ["opencode.ai", "https://opencode.ai/"],
    ["media.openreel.video", "https://media.openreel.video/"],
  ]) {
    try {
      const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(4000), redirect: "manual" });
      sources[name] = { reachable: res.status > 0 && res.status < 500, status: res.status };
    } catch (error) {
      sources[name] = { reachable: false, error: error?.cause?.code ?? error?.message ?? String(error) };
    }
  }
  const report = {
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch },
    disk: {
      repoFreeGb: freeGb(REPO_ROOT),
      hdFreeGb: fs.existsSync("/Volumes/HD") ? freeGb("/Volumes/HD") : null,
    },
    cachesMb: {
      comfyCheckpoints: dirSizeMb(path.join(comfyDir, "models", "checkpoints")),
      comfyIpAdapter: dirSizeMb(path.join(comfyDir, "models", "ipadapter")),
      comfyUpscale: dirSizeMb(path.join(comfyDir, "models", "upscale_models")),
      comfyUnet: dirSizeMb(path.join(comfyDir, "models", "unet")),
      fastmetalWeights: dirSizeMb(path.join(fastmetalHome, "FastMetal-5B-QAD")),
      whisperModels: dirSizeMb(path.join(REPO_ROOT, "services", "whisper", "models")),
      motionModels: dirSizeMb(path.join(REPO_ROOT, "services", "motion", "models")),
      indexttsCheckpoints: dirSizeMb(path.join(REPO_ROOT, "services", "indextts2", "checkpoints")),
    },
    services: {
      comfyui: comfy.ok ? { version: comfy.json?.system?.comfyui_version ?? "?" } : { unreachable: comfy.error ?? comfy.status },
      fastmetal: fastmetal.ok ? { modelReady: fastmetal.json?.model_ready === true } : { unreachable: fastmetal.error ?? fastmetal.status },
      api: api.ok ? { ok: api.json?.ok, ffmpeg: api.json?.ffmpeg, db: api.json?.db } : { unreachable: api.error ?? api.status },
      indextts2: tts.ok ? { engine: tts.json?.engine, device: tts.json?.device, fallback: tts.json?.fallback || "" } : { unreachable: tts.error ?? tts.status },
    },
    externalSources: sources,
  };
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const lines = [
    `月度环境巡检 · ${report.generatedAt}`,
    `主机: ${report.host.platform}/${report.host.arch}`,
    `磁盘: repo ${report.disk.repoFreeGb} GB 可用` + (report.disk.hdFreeGb == null ? "" : ` · /Volumes/HD ${report.disk.hdFreeGb} GB 可用`),
    "模型缓存:",
    ...Object.entries(report.cachesMb).map(([key, mb]) => `  ${mb == null ? "-" : `${mb} MB`}  ${key}`),
    "服务:",
    ...Object.entries(report.services).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`),
    "外部源:",
    ...Object.entries(report.externalSources).map(([key, value]) => `  ${key}: ${value.reachable ? "可达" : "不可达"} ${value.status ?? value.error ?? ""}`),
  ];
  console.log(lines.join("\n"));
}

main().catch((error) => {
  console.error(`✖ ${error.message}`);
  process.exitCode = 1;
});
