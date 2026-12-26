#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * 本地模型完整性清单（models.lock）：生成与校验 SHA-256。
 *
 * 只读校验/写入清单，不参与下载。模型下载与安装仍必须走
 * `skills/video-pipeline/scripts/bootstrap.mjs --only=... --yes`。
 *
 * 清单里的路径使用可移植占位符 `${COMFYUI_DIR}` 与 `${REPO_ROOT}`，
 * 不写入任何机器上的绝对路径。
 *
 * 用法：
 *   node skills/video-pipeline/scripts/models-lock.mjs verify [--json]
 *   node skills/video-pipeline/scripts/models-lock.mjs generate
 *   node skills/video-pipeline/scripts/models-lock.mjs verify --lock models.lock --comfyui /path/to/ComfyUI
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, loadRepoEnv } from "./env.mjs";

loadRepoEnv(REPO_ROOT);

const LOCK_VERSION = 1;
const MODEL_EXTENSIONS = new Set([".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".onnx", ".tflite"]);
const REPO_MODEL_DIRS = [
  "services/whisper/models",
  "services/mediapipe/models",
  "services/motion/models",
  "services/indextts2/checkpoints",
];

function parseArgs(argv) {
  const options = {
    command: null,
    lock: null,
    root: REPO_ROOT,
    comfyui: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "verify" || arg === "generate") {
      if (options.command) throw new Error(`重复的子命令: ${arg}`);
      options.command = arg;
    } else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--lock") options.lock = argv[++i] ?? null;
    else if (arg.startsWith("--lock=")) options.lock = arg.slice("--lock=".length);
    else if (arg === "--root") options.root = argv[++i] ?? null;
    else if (arg.startsWith("--root=")) options.root = arg.slice("--root=".length);
    else if (arg === "--comfyui") options.comfyui = argv[++i] ?? null;
    else if (arg.startsWith("--comfyui=")) options.comfyui = arg.slice("--comfyui=".length);
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!options.root) throw new Error("--root 需要目录参数");
  if (options.lock === "") throw new Error("--lock 需要文件参数");
  if (options.comfyui === "") throw new Error("--comfyui 需要目录参数");
  return options;
}

function printUsage() {
  console.log(`本地模型完整性清单（models.lock）

用法: node skills/video-pipeline/scripts/models-lock.mjs <command> [选项]

命令:
  verify              校验 models.lock 中每个文件的缺失/大小/哈希（默认）
  generate            扫描本地模型并写入 models.lock

选项:
  --lock <path>       锁文件路径（默认 <root>/models.lock）
  --root <dir>        仓库根目录（默认当前仓库）
  --comfyui <dir>     ComfyUI 根目录（默认 .env 的 COMFYUI_DIR 或 ~/ComfyUI）
  --json              stdout 输出纯 JSON（进度写 stderr）
  --help              显示帮助

退出码: 0 通过；1 校验失败或参数/IO 错误。
模型下载仍只走 bootstrap.mjs --only=... --yes。`);
}

function resolveComfyDir(options) {
  const fromEnv = String(process.env.COMFYUI_DIR ?? "").trim();
  const raw = options.comfyui || fromEnv || path.join(os.homedir(), "ComfyUI");
  return path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
}

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

function isInside(file, root) {
  const rel = path.relative(root, file);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function tokenizePath(file, roots) {
  if (isInside(file, roots.comfyui)) return `\${COMFYUI_DIR}/${toPosix(path.relative(roots.comfyui, file))}`;
  if (isInside(file, roots.repo)) return `\${REPO_ROOT}/${toPosix(path.relative(roots.repo, file))}`;
  throw new Error(`模型路径越出允许目录（\${COMFYUI_DIR} / \${REPO_ROOT}）: ${file}`);
}

function resolveEntryPath(entryPath, roots) {
  let root;
  let rel;
  if (entryPath.startsWith("${COMFYUI_DIR}/")) {
    root = roots.comfyui;
    rel = entryPath.slice("${COMFYUI_DIR}/".length);
  } else if (entryPath.startsWith("${REPO_ROOT}/")) {
    root = roots.repo;
    rel = entryPath.slice("${REPO_ROOT}/".length);
  } else {
    throw new Error(`锁文件路径必须使用 \${COMFYUI_DIR}/ 或 \${REPO_ROOT}/ 前缀: ${entryPath}`);
  }
  const resolved = path.resolve(root, rel);
  if (!isInside(resolved, root)) throw new Error(`锁文件路径越出根目录: ${entryPath}`);
  return resolved;
}

function isModelFileName(name) {
  if (!name || name.startsWith(".") || name.startsWith("put_")) return false;
  if (/\.part$/i.test(name)) return false;
  return MODEL_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function walkModelFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".cache" || entry.name === ".git") continue;
        stack.push(full);
      } else if (entry.isFile() && isModelFileName(entry.name)) {
        try {
          if (fs.statSync(full).size > 0) results.push(full);
        } catch {
          /* 忽略无法 stat 的条目 */
        }
      }
    }
  }
  return results;
}

function scanModelFiles(roots, warn) {
  const comfyModelsDir = path.join(roots.comfyui, "models");
  if (!fs.existsSync(comfyModelsDir)) {
    warn(`未找到 ComfyUI models 目录: ${comfyModelsDir}`);
  }
  const files = [...walkModelFiles(comfyModelsDir)];
  for (const relative of REPO_MODEL_DIRS) {
    files.push(...walkModelFiles(path.join(roots.repo, relative)));
  }
  const unique = [...new Set(files.map((file) => path.resolve(file)))];
  unique.sort((a, b) => tokenizePath(a, roots).localeCompare(tokenizePath(b, roots)));
  return unique;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function humanBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function validateLock(raw, lockPath) {
  if (!raw || typeof raw !== "object") throw new Error(`锁文件格式无效: ${lockPath}`);
  if (raw.version !== LOCK_VERSION) throw new Error(`不支持的锁文件版本: ${String(raw.version)}（期望 ${LOCK_VERSION}）`);
  if (!Array.isArray(raw.entries)) throw new Error(`锁文件缺少 entries 数组: ${lockPath}`);
  const entries = raw.entries.map((entry, index) => {
    const where = `entries[${index}]`;
    if (!entry || typeof entry !== "object") throw new Error(`锁文件 ${where} 不是对象`);
    if (typeof entry.path !== "string" || !entry.path) throw new Error(`锁文件 ${where}.path 无效`);
    if (typeof entry.size !== "number" || !Number.isFinite(entry.size) || entry.size < 0) {
      throw new Error(`锁文件 ${where}.size 无效`);
    }
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new Error(`锁文件 ${where}.sha256 无效`);
    }
    return { path: entry.path, size: entry.size, sha256: entry.sha256.toLowerCase() };
  });
  return entries;
}

async function progress(label, index, total, item, started) {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  process.stderr.write(`[models-lock] ${label} ${index + 1}/${total} (${elapsed}s) ${item}\n`);
}

async function generate(options) {
  const roots = { repo: path.resolve(options.root), comfyui: resolveComfyDir(options) };
  const lockPath = path.resolve(options.lock ?? path.join(roots.repo, "models.lock"));
  const warn = (message) => {
    if (options.json) process.stderr.write(`[models-lock] ${message}\n`);
    else console.warn(`! ${message}`);
  };
  const files = scanModelFiles(roots, warn);
  if (!files.length) throw new Error("未发现任何模型文件，未写入 models.lock");
  const started = Date.now();
  const entries = [];
  let totalBytes = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const stat = fs.statSync(file);
    const tokenized = tokenizePath(file, roots);
    await progress("hash", i, files.length, tokenized, started);
    const sha256 = await sha256File(file);
    entries.push({ path: tokenized, size: stat.size, sha256 });
    totalBytes += stat.size;
  }
  const lock = {
    version: LOCK_VERSION,
    generatedAt: new Date().toISOString(),
    roots: { comfyui: "${COMFYUI_DIR}", repo: "${REPO_ROOT}" },
    entries,
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const part = `${lockPath}.part`;
  fs.writeFileSync(part, `${JSON.stringify(lock, null, 2)}\n`);
  fs.renameSync(part, lockPath);
  const durationSec = Math.round((Date.now() - started) / 100) / 10;
  const report = {
    ok: true,
    command: "generate",
    lock: lockPath,
    entries: entries.length,
    totalBytes,
    durationSec,
  };
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`已写入 ${lockPath}: ${entries.length} 个模型，共 ${humanBytes(totalBytes)}（${durationSec}s）`);
  }
  return 0;
}

async function verify(options) {
  const roots = { repo: path.resolve(options.root), comfyui: resolveComfyDir(options) };
  const lockPath = path.resolve(options.lock ?? path.join(roots.repo, "models.lock"));
  if (!fs.existsSync(lockPath)) throw new Error(`找不到锁文件: ${lockPath}（先运行 generate）`);
  const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const entries = validateLock(raw, lockPath);
  const resolved = entries.map((entry) => ({ ...entry, resolvedPath: resolveEntryPath(entry.path, roots) }));
  const started = Date.now();
  const missing = [];
  const mismatches = [];
  let passed = 0;
  for (let i = 0; i < resolved.length; i += 1) {
    const entry = resolved[i];
    await progress("verify", i, resolved.length, entry.path, started);
    let stat;
    try {
      stat = fs.statSync(entry.resolvedPath);
    } catch {
      missing.push(entry.path);
      continue;
    }
    if (!stat.isFile()) {
      missing.push(entry.path);
      continue;
    }
    if (stat.size !== entry.size) {
      mismatches.push({
        path: entry.path,
        reason: "size",
        expectedSize: entry.size,
        actualSize: stat.size,
        expectedSha256: entry.sha256,
      });
      continue;
    }
    const actualSha256 = await sha256File(entry.resolvedPath);
    if (actualSha256 !== entry.sha256) {
      mismatches.push({
        path: entry.path,
        reason: "sha256",
        expectedSize: entry.size,
        actualSize: stat.size,
        expectedSha256: entry.sha256,
        actualSha256,
      });
      continue;
    }
    passed += 1;
  }
  const ok = missing.length === 0 && mismatches.length === 0 && passed === entries.length;
  const durationSec = Math.round((Date.now() - started) / 100) / 10;
  const report = {
    ok,
    command: "verify",
    lock: lockPath,
    lockVersion: raw.version,
    checked: entries.length,
    passed,
    missing,
    mismatches,
    durationSec,
  };
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const item of missing) console.log(`✗ 缺失: ${item}`);
    for (const item of mismatches) {
      if (item.reason === "size") {
        console.log(`✗ 大小变化: ${item.path}（期望 ${item.expectedSize}，实际 ${item.actualSize}）`);
      } else {
        console.log(
          `✗ 哈希不匹配: ${item.path}（期望 ${item.expectedSha256.slice(0, 12)}…，实际 ${item.actualSha256.slice(0, 12)}…）`,
        );
      }
    }
    if (ok) {
      console.log(`模型完整性校验通过：${passed}/${entries.length} 个文件（${durationSec}s）`);
    } else {
      console.log(`模型完整性校验失败：通过 ${passed}/${entries.length}，缺失 ${missing.length}，异常 ${mismatches.length}`);
    }
  }
  return ok ? 0 : 1;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return 0;
  }
  const command = options.command ?? "verify";
  return command === "generate" ? generate(options) : verify(options);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`✖ ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  },
);
