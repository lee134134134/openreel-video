#!/usr/bin/env node
/**
 * 全链路体检（只读）：对照 pipeline.config.json 的硬件档位，检查
 * Node / 平台 / 内存 / ComfyUI（可达性、设备、启动参数、模型、节点）/
 * indexTTS2 / FFmpeg / 磁盘 / 本地 skills。
 *
 * 不下载、不启动、不修改任何东西。退出码：0 就绪；1 有失败项（--strict 时警告也算失败）。
 *
 * 用法：
 *   node skills/video-pipeline/scripts/doctor.mjs
 *   node skills/video-pipeline/scripts/doctor.mjs --profile m4-24gb --strict
 *   node skills/video-pipeline/scripts/doctor.mjs --json
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRepoEnv } from "./env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(SKILL_ROOT, "../..");
loadRepoEnv(REPO_ROOT);
const CONFIG = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, "pipeline.config.json"), "utf8"));

const ICONS = { pass: "✓", warn: "!", fail: "✗", skip: "-" };

function parseArgs(argv) {
  const options = { profile: null, json: false, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--profile") {
      options.profile = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith("--profile=")) options.profile = arg.slice("--profile=".length);
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function printUsage() {
  console.log(`AI 视频流水线体检

用法: node skills/video-pipeline/scripts/doctor.mjs [选项]

选项:
  --profile <id>  指定档位（默认按平台/架构自动匹配）
  --strict        警告也算失败（用于 M4 部署验收）
  --json          输出 JSON 报告
  --help          显示帮助`);
}

function memoryGb() {
  return os.totalmem() / 1024 ** 3;
}

function detectProfile() {
  const platform = os.platform();
  const arch = os.arch();
  const gb = memoryGb();
  const candidates = Object.entries(CONFIG.profiles).filter(
    ([, profile]) =>
      profile.match.platform === platform &&
      profile.match.arch === arch &&
      gb + 1 >= (profile.match.minMemoryGb ?? 0),
  );
  if (candidates.length) return candidates[0][0];
  return CONFIG.defaultProfile === "auto" ? Object.keys(CONFIG.profiles)[0] : CONFIG.defaultProfile;
}

function networkError(error) {
  return error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error);
}

async function getJson(url, timeoutMs = 4000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json, text, error: null };
  } catch (error) {
    return { ok: false, status: 0, json: null, text: "", error: networkError(error) };
  }
}

function expandPath(value) {
  const expanded = String(value ?? "").replace(/^~(?=$|\/)/, os.homedir());
  return path.resolve(REPO_ROOT, expanded);
}

function listModels(infoJson, nodeClass, inputName) {
  const list = infoJson?.[nodeClass]?.input?.required?.[inputName]?.[0];
  return Array.isArray(list) ? list.filter((name) => typeof name === "string") : [];
}

function classifyModels(models, families) {
  return models.filter((name) => families.some((family) => name.toLowerCase().includes(family.toLowerCase())));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const profileId = options.profile ?? detectProfile();
  const profile = CONFIG.profiles[profileId];
  if (!profile) throw new Error(`未知档位 ${profileId}，可选: ${Object.keys(CONFIG.profiles).join(", ")}`);

  const checks = [];
  const record = (id, label, level, detail) => checks.push({ id, label, level, detail });

  // 1. 运行时基础
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  record(
    "env.node",
    "Node.js",
    nodeMajor >= CONFIG.checks.minNodeMajor ? "pass" : "fail",
    `v${process.versions.node}（下限 ${CONFIG.checks.minNodeMajor}）`,
  );

  const platformOk = os.platform() === profile.match.platform && os.arch() === profile.match.arch;
  record(
    "env.platform",
    "平台",
    platformOk ? "pass" : "warn",
    platformOk
      ? `${os.platform()}/${os.arch()}`
      : `当前 ${os.platform()}/${os.arch()}，档位期望 ${profile.match.platform}/${profile.match.arch}（MPS 相关项无法在此验证）`,
  );

  const gb = memoryGb();
  record(
    "env.memory",
    "内存",
    gb + 1 >= profile.budget.memoryGb ? "pass" : "warn",
    `${gb.toFixed(1)} GB（档位预算 ${profile.budget.memoryGb} GB，预留 ${profile.budget.reserveGb} GB）`,
  );

  // 2. ComfyUI
  const comfy = profile.comfyui;
  const stats = await getJson(`${comfy.baseUrl}/system_stats`);
  const comfyUp = stats.ok && stats.json;
  record(
    "comfy.reachable",
    "ComfyUI 服务",
    comfyUp ? "pass" : "fail",
    comfyUp
      ? `${comfy.baseUrl} · v${stats.json.system?.comfyui_version ?? "?"}`
      : `${comfy.baseUrl} 不可达: ${stats.error ?? `HTTP ${stats.status}`}`,
  );

  if (comfyUp) {
    const device = stats.json.devices?.[0] ?? {};
    const expectsMps = profile.match.arch === "arm64";
    const deviceLevel = expectsMps && device.type !== "mps" ? "warn" : "pass";
    record(
      "comfy.device",
      "推理设备",
      deviceLevel,
      `${device.type ?? "unknown"}${device.name ? ` (${device.name})` : ""}${
        expectsMps && device.type !== "mps" ? "；M4 目标应启用 MPS" : ""
      }`,
    );

    const argv = (stats.json.system?.argv ?? []).join(" ");
    const missingArgs = comfy.startupArgs.filter((arg) => !argv.includes(arg));
    const forbiddenArgs = (comfy.forbiddenArgs ?? []).filter((arg) => argv.includes(arg));
    const argsLevel = missingArgs.length || forbiddenArgs.length ? (expectsMps ? "fail" : "warn") : "pass";
    record(
      "comfy.args",
      "启动参数",
      argsLevel,
      missingArgs.length || forbiddenArgs.length
        ? `缺少 ${missingArgs.join(" ") || "无"}；出现禁用 ${forbiddenArgs.join(" ") || "无"}；应使用: python main.py ${comfy.startupArgs.join(" ")}`
        : comfy.startupArgs.join(" ") || "(无特殊参数)",
    );
  } else {
    record("comfy.device", "推理设备", "skip", "ComfyUI 不可达");
    record("comfy.args", "启动参数", "skip", "ComfyUI 不可达");
  }

  // 3. 模型与节点
  const families = CONFIG.checks.modelFamilies;
  if (comfyUp) {
    const ckpt = await getJson(`${comfy.baseUrl}/object_info/CheckpointLoaderSimple`);
    const checkpoints = listModels(ckpt.json, "CheckpointLoaderSimple", "ckpt_name");
    const imageModels = classifyModels(checkpoints, families.image);
    const videoCheckpoints = classifyModels(checkpoints, families.video);

    record(
      "comfy.checkpoints",
      "Checkpoint",
      checkpoints.length === 0 ? "fail" : imageModels.length ? "pass" : "warn",
      checkpoints.length === 0
        ? "models/checkpoints 为空"
        : `${checkpoints.length} 个；出图 ${imageModels.length} 个；视频 ${videoCheckpoints.length} 个`,
    );

    const unet = await getJson(`${comfy.baseUrl}/object_info/UNETLoader`);
    const unets = listModels(unet.json, "UNETLoader", "unet_name");
    const videoUnets = classifyModels(unets, families.video);
    const videoModels = [...new Set([...videoUnets, ...videoCheckpoints])];
    record(
      "comfy.videoModels",
      "视频模型",
      videoModels.length ? "pass" : "warn",
      videoModels.length
        ? `${videoModels.length} 个: ${videoModels.join(", ")}`
        : `没有 LTX/Wan 类模型（UNET ${unets.length} 个、Checkpoint ${checkpoints.length} 个），只能出图 + PPT 运镜`,
    );

    for (const node of CONFIG.checks.requiredNodes) {
      const info = await getJson(`${comfy.baseUrl}/object_info/${node}`);
      const present = Boolean(info.json?.[node]);
      record(`comfy.node.${node}`, `节点 ${node}`, present ? "pass" : "fail", present ? "已安装" : "缺失（核心节点）");
    }
    for (const node of CONFIG.checks.optionalNodes) {
      const info = await getJson(`${comfy.baseUrl}/object_info/${node}`);
      const present = Boolean(info.json?.[node]);
      // Optional nodes never block M6 acceptance; report missing ones as
      // skipped (informational) so `--strict` stays green on minimal installs.
      record(`comfy.node.${node}`, `节点 ${node}`, present ? "pass" : "skip", present ? "已安装" : "未安装（可选，不影响 M6 默认链路）");
    }
  } else {
    for (const node of [...CONFIG.checks.requiredNodes, ...CONFIG.checks.optionalNodes]) {
      record(`comfy.node.${node}`, `节点 ${node}`, "skip", "ComfyUI 不可达");
    }
    record("comfy.checkpoints", "Checkpoint", "skip", "ComfyUI 不可达");
    record("comfy.videoModels", "视频模型", "skip", "ComfyUI 不可达");
  }

  // 4. indexTTS2
  const tts = profile.tts;
  const health = await getJson(`${tts.baseUrl}/health`);
  if (health.ok && health.json) {
    const fallback = Boolean(health.json.fallback);
    const device = String(health.json.device ?? "?");
    const voices = Array.isArray(health.json.voices) ? health.json.voices.length : undefined;
    record(
      "tts.reachable",
      "indexTTS2",
      fallback ? "warn" : "pass",
      `${tts.baseUrl} · engine=${health.json.engine ?? "?"} · device=${device}${
        device === "cpu" ? "（CPU 模式：RTF≈7.5，30s 旁白约 3–4 分钟）" : ""
      }${fallback ? `（回退引擎 ${health.json.fallback} → 阻塞：不依赖 macos-say 才算就绪）` : ""}${
        voices === undefined ? "" : ` · voices=${voices}（services/indextts2/voices/）`
      }`,
    );
  } else {
    record(
      "tts.reachable",
      "indexTTS2",
      "warn",
      `${tts.baseUrl} 不可达: ${health.error ?? `HTTP ${health.status}`}；启动: services/indextts2（Apple Silicon 可用 uv 原生安装）`,
    );
  }

  // 5. FFmpeg（含字幕滤镜能力：drawtext 或 subtitles/libass 至少一种）
  const ffmpegBin = String(process.env.FFMPEG_PATH ?? "").trim() || "ffmpeg";
  let ffmpegDetail = "";
  let ffmpegOk = true;
  let subtitleCapability = "none";
  try {
    ffmpegDetail = execFileSync(ffmpegBin, ["-version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n")[0];
    try {
      const filters = execFileSync(ffmpegBin, ["-hide_banner", "-filters"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 8 * 1024 * 1024,
      });
      if (/\bdrawtext\b/.test(filters)) subtitleCapability = "drawtext";
      else if (/\bsubtitles\b/.test(filters)) subtitleCapability = "ass";
    } catch {
      subtitleCapability = "none";
    }
  } catch {
    ffmpegOk = false;
    ffmpegDetail = "未找到 ffmpeg";
  }
  record(
    "render.ffmpeg",
    "FFmpeg",
    ffmpegOk ? "pass" : "fail",
    `${ffmpegBin} · ${ffmpegDetail}${ffmpegOk ? ` · 字幕滤镜=${subtitleCapability}` : ""}`,
  );
  record(
    "render.subtitles",
    "FFmpeg 字幕滤镜",
    !ffmpegOk ? "fail" : subtitleCapability === "none" ? "fail" : "pass",
    ffmpegOk
      ? subtitleCapability === "none"
        ? "缺少 drawtext/subtitles/libass；可安装 ffmpeg-full 并设置 FFMPEG_PATH"
        : `可用: ${subtitleCapability}`
      : "FFmpeg 不可用",
  );

  // 5b. FastMetal 本地视频引擎
  const fastmetalBase = String(process.env.FASTMETAL_BASE_URL ?? "").trim() || "http://127.0.0.1:8766";
  const fastmetal = await getJson(`${fastmetalBase}/api/status`);
  if (fastmetal.ok && fastmetal.json) {
    const ready = fastmetal.json.model_ready !== false;
    record(
      "fastmetal.reachable",
      "FastMetal 引擎",
      ready ? "pass" : "fail",
      `${fastmetalBase} · model_ready=${fastmetal.json.model_ready === true ? "true" : "false"}${
        fastmetal.json.running ? " · 生成中" : ""
      }${ready ? "" : "（模型权重不完整）"}`,
    );
  } else {
    record(
      "fastmetal.reachable",
      "FastMetal 引擎",
      "fail",
      `${fastmetalBase} 不可达: ${fastmetal.error ?? `HTTP ${fastmetal.status}`}；运行 start.sh 或 $FASTMETAL_HOME/.venv/bin/python gen_server.py`,
    );
  }

  // 5c. 2.5D Parallax 运行环境
  const motionPython = String(process.env.PYTHON_BIN ?? "").trim() || path.join(REPO_ROOT, "services/motion/.venv/bin/python");
  const motionModel = path.join(REPO_ROOT, "services/motion/models/depth_anything_v2_small.onnx");
  try {
    const motionOut = execFileSync(
      motionPython,
      ["-c", "import cv2, numpy; print('motion-core-ok')"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 },
    );
    let onnxOk = false;
    try {
      execFileSync(motionPython, ["-c", "import onnxruntime"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15_000,
      });
      onnxOk = true;
    } catch {
      onnxOk = false;
    }
    record(
      "motion.env",
      "Parallax 环境",
      onnxOk && fs.existsSync(motionModel) ? "pass" : "warn",
      `${motionPython} · cv2/numpy=${motionOut.includes("motion-core-ok") ? "ok" : "missing"} · onnxruntime=${
        onnxOk ? "ok" : "missing（将使用伪深度降级）"
      } · depth_model=${fs.existsSync(motionModel) ? "ok" : "missing"}`,
    );
  } catch {
    record(
      "motion.env",
      "Parallax 环境",
      "fail",
      `${motionPython} 不可导入 cv2/numpy；运行 bash services/motion/setup.sh 重建 .venv`,
    );
  }

  // 6. 磁盘
  try {
    const stat = await fs.promises.statfs(REPO_ROOT);
    const freeGb = (stat.bavail * stat.bsize) / 1024 ** 3;
    const min = CONFIG.checks.minFreeDiskGb;
    record(
      "storage.disk",
      "磁盘空间",
      freeGb >= min ? "pass" : freeGb >= 5 ? "warn" : "fail",
      `可用 ${freeGb.toFixed(1)} GB（模型/临时文件下限 ${min} GB）`,
    );
  } catch (error) {
    record("storage.disk", "磁盘空间", "warn", `无法读取: ${error.message}`);
  }

  // 7. 本地 Skills
  for (const skill of CONFIG.skills) {
    const entryPath = path.join(REPO_ROOT, skill.path, skill.entry);
    const present = fs.existsSync(entryPath);
    record(
      `skills.${skill.id}`,
      `Skill ${skill.id}`,
      present ? "pass" : "warn",
      present ? `${skill.path}@${skill.version} · ${skill.entry}` : `缺少 ${entryPath}`,
    );
  }

  // 8. ComfyUI 目录（只检查，不创建）
  const comfyDir = expandPath(process.env[comfy.dirEnv] ?? comfy.defaultDir);
  record(
    "comfy.dir",
    "ComfyUI 目录",
    fs.existsSync(comfyDir) ? "pass" : "fail",
    `${comfyDir}${fs.existsSync(comfyDir) ? "" : "（不存在；bootstrap 前需先安装 ComfyUI 或设置 COMFYUI_DIR）"}`,
  );

  // 汇总
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.level] += 1;
  const ready = summary.fail === 0 && (!options.strict || summary.warn === 0);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          profile: profileId,
          label: profile.label,
          platform: os.platform(),
          arch: os.arch(),
          memoryGb: Number(gb.toFixed(1)),
          strict: options.strict,
          ready,
          summary,
          checks,
        },
        null,
        2,
      ),
    );
  } else {
    const lines = [
      `AI 视频流水线体检 · profile=${profileId}`,
      profile.label,
      "────────────────────────────────────────────",
      ...checks.map((check) => `${ICONS[check.level]} ${check.label}: ${check.detail}`),
      "────────────────────────────────────────────",
      `汇总: 通过 ${summary.pass} · 警告 ${summary.warn} · 失败 ${summary.fail} · 跳过 ${summary.skip} → ${
        ready ? "就绪" : "未就绪"
      }`,
    ];
    if (!ready && !options.strict) lines.push("提示: 部署验收请加 --strict，让警告也计入失败。");
    console.log(lines.join("\n"));
  }

  process.exitCode = ready ? 0 : 1;
}

main().catch((error) => {
  console.error(`✖ ${error.message}`);
  process.exitCode = 1;
});
