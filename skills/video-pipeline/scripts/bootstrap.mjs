#!/usr/bin/env node
/**
 * 依赖按需安装/更新（默认只预览，绝不自动下载）。
 *
 * 组件清单在 pipeline.config.json 的 components 里：ComfyUI 自定义节点（git）
 * 与模型文件（curl）。默认输出将要执行的命令；只有显式 --yes 才会真正执行。
 *
 * 安全约束：
 *  - 不拼接 shell 字符串，git/curl 都以参数数组调用；
 *  - 目标路径必须位于 ${COMFYUI_DIR} 之内；
 *  - 下载前先检查磁盘余量；
 *  - 组件 source 为空时只报告手动安装提示。
 *
 * 用法：
 *   node skills/video-pipeline/scripts/bootstrap.mjs            # 预览
 *   node skills/video-pipeline/scripts/bootstrap.mjs --check    # 只看已装/缺失
 *   node skills/video-pipeline/scripts/bootstrap.mjs --yes      # 真正安装（需确认）
 *   node skills/video-pipeline/scripts/bootstrap.mjs --only model-vae-ft-mse --yes
 */
import { spawnSync } from "node:child_process";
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

function parseArgs(argv) {
  const options = { check: false, yes: false, only: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") options.check = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--only") options.only = (argv[i + 1] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    else if (arg.startsWith("--only=")) options.only = arg.slice("--only=".length).split(",").map((id) => id.trim()).filter(Boolean);
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function printUsage() {
  console.log(`依赖按需安装/更新

用法: node skills/video-pipeline/scripts/bootstrap.mjs [选项]

选项:
  --check        只报告已安装/缺失，不执行任何命令
  --yes          真正执行安装/更新（默认只预览）
  --only <ids>   只处理指定组件，逗号分隔
  --json         输出 JSON 报告
  --help         显示帮助`);
}

function detectProfile() {
  const platform = os.platform();
  const arch = os.arch();
  const memory = os.totalmem() / 1024 ** 3;
  const found = Object.entries(CONFIG.profiles).find(
    ([, profile]) =>
      profile.match.platform === platform &&
      profile.match.arch === arch &&
      memory + 1 >= (profile.match.minMemoryGb ?? 0),
  );
  return found?.[1] ?? CONFIG.profiles[Object.keys(CONFIG.profiles)[0]];
}

function humanGb(bytes) {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

function sizeOf(target) {
  try {
    const stat = fs.statSync(target);
    if (stat.isFile()) return stat.size;
    let total = 0;
    for (const entry of fs.readdirSync(target, { recursive: true })) {
      try {
        total += fs.statSync(path.join(target, entry)).size;
      } catch {
        /* 忽略符号链接等 */
      }
    }
    return total;
  } catch {
    return 0;
  }
}

function isInstalled(component, target) {
  if (component.kind === "comfy-model") {
    try {
      return fs.statSync(target).size > 0;
    } catch {
      return false;
    }
  }
  if (component.kind === "hf-bundle") {
    const files = Array.isArray(component.files) ? component.files : [];
    return files.length > 0 && files.every((rel) => {
      try {
        return fs.statSync(path.join(target, rel)).size > 0;
      } catch {
        return false;
      }
    });
  }
  return fs.existsSync(target);
}

function downloadCommand(source, dest) {
  if (hasAria2()) {
    return {
      command: "aria2c",
      args: [
        "--continue=true",
        "--max-connection-per-server=16",
        "--split=16",
        "--min-split-size=1M",
        "--file-allocation=none",
        "--allow-overwrite=true",
        "--auto-file-renaming=false",
        "--summary-interval=30",
        "--console-log-level=warn",
        `--dir=${path.dirname(dest)}`,
        `--out=${path.basename(dest)}.part`,
        source,
      ],
      dest,
    };
  }
  return {
    command: "curl",
    args: ["-L", "--fail", "--retry", "2", "-C", "-", "-o", `${dest}.part`, source],
    dest,
  };
}

async function freeDiskGb() {
  const stat = await fs.promises.statfs(REPO_ROOT);
  return (stat.bavail * stat.bsize) / 1024 ** 3;
}

function hasAria2() {
  const probe = spawnSync("aria2c", ["--version"], { stdio: "ignore" });
  return !probe.error && probe.status === 0;
}

function planFor(component, target, installed) {
  if (installed) {
    if (component.kind === "comfy-node" && fs.existsSync(path.join(target, ".git"))) {
      return { action: "update", command: "git", args: ["-C", target, "pull", "--ff-only"] };
    }
    return { action: "skip", command: null, args: [] };
  }
  if (!component.source) return { action: "manual", command: null, args: [] };
  if (component.kind === "comfy-node") {
    return { action: "install", command: "git", args: ["clone", "--depth", "1", component.source, target] };
  }
  if (component.kind === "comfy-model") {
    if (hasAria2()) {
      return {
        action: "install",
        command: "aria2c",
        args: [
          "--continue=true",
          "--max-connection-per-server=16",
          "--split=16",
          "--min-split-size=1M",
          "--file-allocation=none",
          "--allow-overwrite=true",
          "--auto-file-renaming=false",
          "--summary-interval=30",
          "--console-log-level=warn",
          `--dir=${path.dirname(target)}`,
          `--out=${path.basename(target)}.part`,
          component.source,
        ],
      };
    }
    return {
      action: "install",
      command: "curl",
      args: ["-L", "--fail", "--retry", "2", "-C", "-", "-o", `${target}.part`, component.source],
    };
  }
  return { action: "manual", command: null, args: [] };
}

function run(command, args) {
  console.log(`▶ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw new Error(`${command} 启动失败: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} 退出码 ${result.status}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  const profile = detectProfile();
  const comfyDir = path.resolve(
    String(process.env[profile.comfyui.dirEnv] ?? profile.comfyui.defaultDir).replace(/^~(?=$|\/)/, os.homedir()),
  );

  const all = CONFIG.components ?? [];
  const selected = options.only
    ? all.filter((component) => options.only.includes(component.id))
    : all;
  if (options.only && selected.length !== options.only.length) {
    const known = new Set(all.map((component) => component.id));
    throw new Error(`未知组件: ${options.only.filter((id) => !known.has(id)).join(", ")}`);
  }

  const rows = [];
  let missingModelGb = 0;
  for (const component of selected) {
    const target = path.resolve(
      String(component.target).replace("${COMFYUI_DIR}", comfyDir).replace("${REPO_ROOT}", REPO_ROOT),
    );
    const roots = component.kind === "hf-bundle" ? [comfyDir, REPO_ROOT] : [comfyDir];
    if (!roots.some((root) => target === root || target.startsWith(`${root}${path.sep}`))) {
      throw new Error(`组件 ${component.id} 的目标越出允许目录: ${target}`);
    }
    const installed = isInstalled(component, target);
    if (!installed && (component.kind === "comfy-model" || component.kind === "hf-bundle")) {
      missingModelGb += Number(component.sizeHintGb ?? 0);
    }
    if (component.kind === "hf-bundle") {
      const base = String(component.source ?? "").replace(/\/+$/, "");
      const commands = (Array.isArray(component.files) ? component.files : []).map((rel) =>
        downloadCommand(`${base}/${rel}`, path.join(target, rel)),
      );
      rows.push({
        id: component.id,
        kind: component.kind,
        note: component.note ?? "",
        target,
        installed,
        size: installed ? humanGb(sizeOf(target)) : component.sizeHintGb ? `~${component.sizeHintGb} GB` : "",
        action: installed ? "skip" : "install",
        commands,
      });
      continue;
    }
    const plan = planFor(component, target, installed);
    rows.push({
      id: component.id,
      kind: component.kind,
      note: component.note ?? "",
      target,
      installed,
      size: installed ? humanGb(sizeOf(target)) : component.sizeHintGb ? `~${component.sizeHintGb} GB` : "",
      ...plan,
    });
  }

  if (options.check || options.json) {
    const report = {
      comfyDir,
      profile: profile.label,
      components: rows.map(({ command, args, ...row }) => row),
      skills: CONFIG.skills.map((skill) => ({ ...skill, update: "随仓库 git pull" })),
    };
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const lines = [`依赖检查 · ComfyUI 目录: ${comfyDir}`, "────────────────────────────────────────────"];
      for (const row of rows) {
        lines.push(`${row.installed ? "✓" : "✗"} ${row.id} [${row.kind}] ${row.installed ? `已安装 ${row.size}` : `缺失 ${row.size}`}`);
        if (row.note) lines.push(`    ${row.note}`);
      }
      lines.push("Skill 更新: 随仓库 git pull（见 skill.md）");
      console.log(lines.join("\n"));
    }
    return;
  }

  const actions = rows.filter((row) => row.action === "install" || row.action === "update");
  if (!actions.length) {
    console.log("所有组件已就绪，无需操作。");
    return;
  }

  const freeGb = await freeDiskGb();
  if (missingModelGb > 0 && freeGb < missingModelGb + 5) {
    throw new Error(
      `磁盘不足：待下载约 ${missingModelGb.toFixed(1)} GB，可用 ${freeGb.toFixed(1)} GB（另需 5 GB 余量）`,
    );
  }

  if (!options.yes) {
    console.log(`预览模式（未做任何修改）· ComfyUI 目录: ${comfyDir}`);
    console.log("────────────────────────────────────────────");
    for (const row of actions) {
      console.log(`[${row.action}] ${row.id}`);
      if (row.commands) {
        for (const item of row.commands) console.log(`  ${item.command} ${item.args.join(" ")}`);
      } else {
        console.log(`  ${row.command} ${row.args.join(" ")}`);
      }
    }
    for (const row of rows.filter((item) => item.action === "manual")) {
      console.log(`[manual] ${row.id}: 无自动来源，请按 skill.md 手动安装到 ${row.target}`);
    }
    console.log("────────────────────────────────────────────");
    console.log("确认后加 --yes 执行；安装 ComfyUI 节点后需重启 ComfyUI。");
    return;
  }

  for (const row of actions) {
    if (row.commands) {
      for (const item of row.commands) {
        fs.mkdirSync(path.dirname(item.dest), { recursive: true });
        run(item.command, item.args);
        fs.renameSync(`${item.dest}.part`, item.dest);
      }
      continue;
    }
    if (row.command === "git" && row.action === "install") {
      fs.mkdirSync(path.dirname(row.target), { recursive: true });
    }
    if (row.command === "curl" || row.command === "aria2c") {
      fs.mkdirSync(path.dirname(row.target), { recursive: true });
    }
    run(row.command, row.args);
    if (row.command === "curl" || row.command === "aria2c") {
      fs.renameSync(`${row.target}.part`, row.target);
    }
  }
  console.log("完成。若安装了 ComfyUI 节点或模型，请重启 ComfyUI。");
}

main().catch((error) => {
  console.error(`✖ ${error.message}`);
  process.exitCode = 1;
});
