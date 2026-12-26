#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * OpenReel thin CLI for agents and local scripts.
 *
 * - Wraps the fixed pipeline scripts (doctor) instead of reimplementing checks.
 * - Talks to the local server for look/render (default http://127.0.0.1:4000).
 * - Probes local files with ffprobe for `media probe`.
 *
 * stdout is always machine-readable JSON for look/render/media probe and is
 * forwarded untouched for `doctor --json`; diagnostics go to stderr.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const DOCTOR_SCRIPT = path.join(REPO_ROOT, "skills/video-pipeline/scripts/doctor.mjs");
const DEFAULT_SERVER = "http://127.0.0.1:4000";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

class UsageError extends Error {}
class ServerUnavailableError extends Error {
  constructor(baseUrl, cause) {
    const detail = cause?.cause?.code || cause?.cause?.message || cause?.message || String(cause);
    super(`无法连接 OpenReel 服务 ${baseUrl}: ${detail}`);
    this.hint = `请先启动服务（默认 ${DEFAULT_SERVER}），或用 --server <url> / OPENREEL_SERVER_URL 指定地址`;
  }
}
class HttpError extends Error {
  constructor(status, body) {
    let detail = "";
    if (body && typeof body === "object") {
      const candidate = body.message ?? body.error ?? body;
      detail = Array.isArray(candidate) ? candidate.join("; ") : typeof candidate === "string" ? candidate : JSON.stringify(candidate);
    } else if (body != null) {
      detail = String(body);
    }
    super(`HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.body = body;
  }
}

function packageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function usage() {
  return `OpenReel CLI ${packageVersion()}

用法:
  openreel doctor [--json] [--strict] [--profile <id>] [--help]
  openreel look <job-id|video-file|/api/files/...> [--count N] [--times t1,t2] [--range start,end] [--no-sheet]
  openreel render <job-id>
  openreel media probe <file>
  openreel --help | --version

全局选项:
  --server <url>   OpenReel 服务地址（默认 ${DEFAULT_SERVER}）
                   优先级: --server > OPENREEL_SERVER_URL > 默认值

说明:
  doctor        调用 skills/video-pipeline/scripts/doctor.mjs（只读体检）；--json 输出可直接交给脚本/AI Studio
  look          POST /api/render/look；本地视频会先上传到 /api/uploads；返回 JSON，ok=false 时退出码为 1
  render        GET /api/render/jobs/<job-id>
  media probe   本地 ffprobe（FFPROBE_PATH 可覆盖）输出 JSON
  --help        -h 也可用

退出码:
  0 成功；1 运行失败（服务不可达、HTTP 错误、look ok=false 或 doctor 未就绪）；2 用法错误`;
}

function normalizeServer(raw) {
  let value = String(raw ?? "").trim() || DEFAULT_SERVER;
  value = value.replace(/\/+$/, "");
  if (value.endsWith("/api")) value = value.slice(0, -4);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new UsageError(`无效的服务地址: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError(`服务地址必须是 http(s): ${raw}`);
  }
  return value;
}

function extractGlobalOptions(argv) {
  const options = { server: process.env.OPENREEL_SERVER_URL || DEFAULT_SERVER, help: false, version: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--server" || arg === "--base-url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new UsageError(`${arg} 需要 URL`);
      options.server = next;
      i += 1;
    } else if (arg.startsWith("--server=")) {
      options.server = arg.slice("--server=".length);
    } else if (arg.startsWith("--base-url=")) {
      options.server = arg.slice("--base-url=".length);
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--version" || arg === "-V") {
      options.version = true;
    } else {
      rest.push(arg);
    }
  }
  options.server = normalizeServer(options.server);
  return { options, rest };
}

function timeoutMs() {
  const value = Number(process.env.OPENREEL_CLI_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

async function fetchWithUnavailable(baseUrl, pathname, init = {}) {
  let response;
  try {
    response = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (error) {
    throw new ServerUnavailableError(baseUrl, error);
  }
  return response;
}

async function parseResponse(response) {
  const text = await response.text();
  let body = text;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } else {
    body = null;
  }
  if (!response.ok) throw new HttpError(response.status, body);
  return body;
}

async function requestJson(baseUrl, pathname, { method = "GET", body } = {}) {
  const response = await fetchWithUnavailable(baseUrl, pathname, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return parseResponse(response);
}

async function uploadVideo(baseUrl, filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    throw new UsageError(`找不到本地视频文件: ${filePath}`);
  }
  if (!stat.isFile()) throw new UsageError(`不是文件: ${filePath}`);
  let blob;
  if (typeof fs.openAsBlob === "function") {
    blob = await fs.openAsBlob(filePath);
  } else {
    blob = new Blob([await fs.promises.readFile(filePath)]);
  }
  const form = new FormData();
  form.append("kind", "video");
  form.append("filename", path.basename(filePath));
  form.append("file", blob, path.basename(filePath));
  const response = await fetchWithUnavailable(baseUrl, "/api/uploads", { method: "POST", body: form });
  const upload = await parseResponse(response);
  if (!upload || typeof upload !== "object" || typeof upload.url !== "string") {
    throw new Error(`上传响应缺少 url: ${JSON.stringify(upload)}`);
  }
  return upload;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function runDoctor(args) {
  if (!fs.existsSync(DOCTOR_SCRIPT)) {
    console.error(`✖ 找不到体检脚本: ${DOCTOR_SCRIPT}`);
    return 1;
  }
  const result = spawnSync(process.execPath, [DOCTOR_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    console.error(`✖ 无法运行 doctor: ${result.error.message}`);
    return 1;
  }
  if (result.signal) {
    console.error(`✖ doctor 被信号终止: ${result.signal}`);
    return 1;
  }
  return result.status ?? 1;
}

function parseCount(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new UsageError(`--count 需要正整数，收到: ${raw}`);
  return value;
}

function parseNumberList(raw, flag) {
  const values = String(raw).split(",").map((part) => Number(part.trim()));
  if (!values.length || values.some((value) => !Number.isFinite(value))) {
    throw new UsageError(`${flag} 需要逗号分隔的数字: ${raw}`);
  }
  return values;
}

function parseLookArgs(args) {
  const body = {};
  let target = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--count") {
      const next = args[i + 1];
      if (next === undefined) throw new UsageError("--count 需要数值");
      body.count = parseCount(next);
      i += 1;
    } else if (arg.startsWith("--count=")) {
      body.count = parseCount(arg.slice("--count=".length));
    } else if (arg === "--times") {
      const next = args[i + 1];
      if (next === undefined) throw new UsageError("--times 需要逗号分隔的时间（秒）");
      body.times = parseNumberList(next, "--times");
      i += 1;
    } else if (arg.startsWith("--times=")) {
      body.times = parseNumberList(arg.slice("--times=".length), "--times");
    } else if (arg === "--range") {
      const next = args[i + 1];
      if (next === undefined) throw new UsageError("--range 需要 start,end（秒）");
      const range = parseNumberList(next, "--range");
      if (range.length !== 2 || range[0] < 0 || range[1] <= range[0]) throw new UsageError(`--range 需要 start,end 且 0 <= start < end: ${next}`);
      body.range = range;
      i += 1;
    } else if (arg.startsWith("--range=")) {
      const value = arg.slice("--range=".length);
      const range = parseNumberList(value, "--range");
      if (range.length !== 2 || range[0] < 0 || range[1] <= range[0]) throw new UsageError(`--range 需要 start,end 且 0 <= start < end: ${value}`);
      body.range = range;
    } else if (arg === "--no-sheet") {
      body.noSheet = true;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`look 未知选项: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError(`look 只接受一个目标（job id 或视频文件），多余参数: ${arg}`);
    }
  }
  if (!target) throw new UsageError("look 需要 job id 或视频文件路径");
  return { target, body };
}

async function runLook(baseUrl, args) {
  const { target, body } = parseLookArgs(args);
  const resolved = path.resolve(target);
  const isFile = fs.existsSync(resolved) && fs.statSync(resolved).isFile();

  if (isFile) {
    const upload = await uploadVideo(baseUrl, resolved);
    body.videoUrl = upload.url;
  } else if (target.startsWith("/api/files/")) {
    body.videoUrl = target;
  } else if (target.startsWith(`${baseUrl}/api/files/`)) {
    body.videoUrl = target.slice(baseUrl.length);
  } else {
    const looksLikePath = target.includes("/") || target.includes("\\") || /\.(mp4|mov|webm|mkv|avi|m4v|mp3|wav|flac)$/i.test(target);
    if (looksLikePath) throw new UsageError(`找不到本地视频文件: ${target}`);
    body.jobId = target;
  }

  const result = await requestJson(baseUrl, "/api/render/look", { method: "POST", body });
  printJson(result);
  return result && typeof result === "object" && result.ok === false ? 1 : 0;
}

function parseSingleArg(args, command) {
  const positional = [];
  for (const arg of args) {
    if (arg === "--json") continue; // JSON is already the default; accepted for symmetry.
    if (arg.startsWith("-")) throw new UsageError(`${command} 未知选项: ${arg}`);
    positional.push(arg);
  }
  if (positional.length !== 1) throw new UsageError(`${command} 需要且只需要一个参数`);
  return positional[0];
}

async function runRender(baseUrl, args) {
  const jobId = parseSingleArg(args, "render");
  const job = await requestJson(baseUrl, `/api/render/jobs/${encodeURIComponent(jobId)}`);
  printJson(job);
  return 0;
}

function runMediaProbe(args) {
  const file = parseSingleArg(args, "media probe");
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new UsageError(`找不到媒体文件: ${file}`);
  const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
  const result = spawnSync(
    ffprobe,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", resolved],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.error) {
    const reason = result.error.code === "ENOENT" ? `找不到 ${ffprobe}（可设置 FFPROBE_PATH）` : result.error.message;
    throw new Error(`ffprobe 执行失败: ${reason}`);
  }
  if (result.status !== 0) {
    throw new Error(`ffprobe 失败 (exit ${result.status}): ${(result.stderr || "").trim().slice(-500)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`ffprobe 输出不是 JSON: ${result.stdout.slice(0, 200)}`);
  }
  printJson(parsed);
  return 0;
}

async function main() {
  const { options, rest } = extractGlobalOptions(process.argv.slice(2));
  if (options.version) {
    console.log(packageVersion());
    return 0;
  }
  const command = rest[0];
  if (options.help || command === "help" || !command) {
    console.log(usage());
    return command || options.help ? 0 : 2;
  }
  const args = rest.slice(1);
  switch (command) {
    case "doctor":
      return runDoctor(args);
    case "look":
      return runLook(options.server, args);
    case "render":
      return runRender(options.server, args);
    case "media": {
      if (args[0] !== "probe") throw new UsageError("media 目前仅支持: media probe <file>");
      return runMediaProbe(args.slice(1));
    }
    default:
      throw new UsageError(`未知命令: ${command}`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`✖ ${error.message}`);
    console.error("运行 openreel --help 查看用法");
    process.exitCode = 2;
  } else if (error instanceof ServerUnavailableError) {
    console.error(`✖ ${error.message}`);
    console.error(`提示: ${error.hint}`);
    process.exitCode = 1;
  } else if (error instanceof HttpError) {
    console.error(`✖ 请求失败: ${error.message}`);
    process.exitCode = 1;
  } else {
    console.error(`✖ ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  }
}
