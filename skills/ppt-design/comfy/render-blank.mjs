#!/usr/bin/env node
/**
 * 最小闭环：参数映射 → 固定 ComfyUI 工作流 → 单张留白配图。
 *
 * 不依赖任何 CUDA/TensorRT 插件，只使用 ComfyUI 公共 HTTP API：
 *   /object_info/{node}  校对检查点是否已安装
 *   /prompt              提交工作流
 *   /history/{id}        轮询结果
 *   /view                取回图片
 *
 * 串行约束：默认持有 comfy/.render.lock，同一时刻只允许一个渲染任务；
 * 进程异常退出留下的陈旧锁会按 PID 存活情况自动清理。
 *
 * 用法：
 *   node comfy/render-blank.mjs                    # 用默认参数生成
 *   node comfy/render-blank.mjs --dry-run          # 只打印注入后的工作流
 *   node comfy/render-blank.mjs --steps 12 --width 1280 --height 720
 *   node comfy/render-blank.mjs --checkpoint v1-5-pruned-emaonly.safetensors
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(HERE, "..");
const LOCK_PATH = path.join(HERE, ".render.lock");

const DEFAULTS = Object.freeze({
  baseUrl: "http://127.0.0.1:8188",
  prompt:
    "minimal empty presentation background, soft dark charcoal gradient, cinematic vignette, generous negative space on the left",
  negative:
    "text, letters, numbers, words, caption, subtitle, watermark, signature, logo, ui, interface, frame, border, clutter, busy composition",
  width: 832,
  height: 480,
  steps: 8,
  cfg: 6.5,
  sampler: "euler",
  scheduler: "normal",
  seed: null,
  checkpoint: null,
  prefix: "ppt-blank",
  out: null,
  timeoutMs: 600_000,
  pollMs: 1000,
  dryRun: false,
  lock: true,
});

const VALUE_OPTIONS = new Set([
  "base-url",
  "prompt",
  "negative",
  "width",
  "height",
  "steps",
  "cfg",
  "sampler",
  "scheduler",
  "seed",
  "checkpoint",
  "prefix",
  "out",
  "timeout",
  "poll",
]);

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
    const [key, inline] = arg.slice(2).split("=", 2);
    if (key === "dry-run") options.dryRun = true;
    else if (key === "no-lock") options.lock = false;
    else if (key === "help") options.help = true;
    else if (VALUE_OPTIONS.has(key)) {
      const value = inline !== undefined ? inline : argv[i + 1];
      if (value === undefined) throw new Error(`--${key} 缺少取值`);
      options[key] = value;
      if (inline === undefined) i += 1;
    } else throw new Error(`未知参数: --${key}`);
  }
  return options;
}

function printUsage() {
  console.log(`render-blank: 通过参数映射调用固定 ComfyUI 工作流

用法: node comfy/render-blank.mjs [选项]

选项:
  --base-url <url>     ComfyUI 地址，默认 http://127.0.0.1:8188
  --prompt <text>      正向提示词
  --negative <text>    负向提示词
  --width <px>         宽度，默认 832（需为 8 的倍数）
  --height <px>        高度，默认 480（需为 8 的倍数）
  --steps <n>          采样步数，默认 8
  --cfg <n>            CFG，默认 6.5
  --sampler <name>     采样器，默认 euler
  --scheduler <name>   调度器，默认 normal
  --seed <n>           随机种子，默认随机
  --checkpoint <name>  检查点文件名，默认自动选择已安装的非视频模型
  --prefix <name>      ComfyUI 输出前缀，默认 ppt-blank
  --out <file>         保存路径，默认 out/blank-<seed>-<ts>.png
  --timeout <ms>       等待上限，默认 600000
  --poll <ms>          轮询间隔，默认 1000
  --dry-run            只打印注入后的工作流，不提交
  --no-lock            跳过串行锁（不推荐）
  --help               显示帮助`);
}

function toNumber(options, key, fallback) {
  const raw = options[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${key} 需要数字，收到 "${raw}"`);
  return value;
}

function resolveOptions(options) {
  const resolved = {
    ...DEFAULTS,
    baseUrl: String(options["base-url"] ?? process.env.COMFYUI_BASE_URL ?? DEFAULTS.baseUrl).replace(/\/+$/, ""),
    prompt: String(options.prompt ?? DEFAULTS.prompt),
    negative: String(options.negative ?? DEFAULTS.negative),
    width: toNumber(options, "width", DEFAULTS.width),
    height: toNumber(options, "height", DEFAULTS.height),
    steps: toNumber(options, "steps", DEFAULTS.steps),
    cfg: toNumber(options, "cfg", DEFAULTS.cfg),
    sampler: String(options.sampler ?? DEFAULTS.sampler),
    scheduler: String(options.scheduler ?? DEFAULTS.scheduler),
    seed:
      options.seed === undefined
        ? crypto.randomInt(0, 2 ** 31 - 1)
        : Math.min(2 ** 31 - 1, Math.max(0, Math.trunc(toNumber(options, "seed", 0)))),
    checkpoint: options.checkpoint ?? null,
    prefix: String(options.prefix ?? DEFAULTS.prefix),
    out: options.out ? path.resolve(options.out) : null,
    timeoutMs: toNumber(options, "timeout", DEFAULTS.timeoutMs),
    pollMs: toNumber(options, "poll", DEFAULTS.pollMs),
    dryRun: Boolean(options.dryRun),
    lock: options.lock !== false,
  };
  for (const key of ["width", "height"]) {
    if (resolved[key] < 64 || resolved[key] > 1920 || resolved[key] % 8 !== 0) {
      throw new Error(`--${key} 需为 8 的倍数且落在 64~1920，收到 ${resolved[key]}`);
    }
  }
  if (resolved.steps < 1 || resolved.steps > 150) throw new Error(`--steps 需在 1~150，收到 ${resolved.steps}`);
  if (resolved.width * resolved.height > 1920 * 1080) throw new Error("分辨率超过 1080p 上限");
  return resolved;
}

function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* 已清理 */
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const owner = Number(fs.readFileSync(lockPath, "utf8").trim());
      let alive = false;
      if (owner > 0) {
        try {
          process.kill(owner, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive) {
        throw new Error(`已有渲染任务在运行 (pid ${owner})；串行队列不允许并发。锁文件: ${lockPath}`);
      }
      fs.unlinkSync(lockPath);
    }
  }
  throw new Error(`无法获取渲染锁: ${lockPath}`);
}

async function request(url, init) {
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new Error(`无法连接 ${url}（ComfyUI 是否已启动？）: ${error.cause?.code ?? error.cause?.message ?? error.message}`, {
      cause: error,
    });
  }
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = null;
  }
  return { response, text, json };
}

function formatPromptError(payload) {
  if (!payload || typeof payload !== "object") return "";
  const lines = [];
  if (payload.error?.message) lines.push(String(payload.error.message));
  if (payload.error?.details) lines.push(String(payload.error.details));
  for (const [nodeId, info] of Object.entries(payload.node_errors ?? {})) {
    const label = info?.class_type ? `${nodeId} (${info.class_type})` : nodeId;
    for (const issue of info?.errors ?? []) {
      lines.push(`${label}: ${issue.message ?? "未知错误"}${issue.details ? ` - ${issue.details}` : ""}`);
    }
  }
  return lines.join("\n");
}

function loadWorkflow(mappingPath) {
  const mapping = JSON.parse(fs.readFileSync(mappingPath, "utf8"));
  const workflowPath = path.resolve(path.dirname(mappingPath), mapping.workflow);
  const workflow = JSON.parse(fs.readFileSync(workflowPath, "utf8"));
  return { mapping, workflow, workflowPath };
}

/** 先做结构校验：映射里的每个 node/input 都必须真实存在，杜绝静默丢失。 */
function verifyMapping(workflow, mapping) {
  for (const [name, targets] of Object.entries(mapping.params ?? {})) {
    if (!Array.isArray(targets) || targets.length === 0) throw new Error(`映射 ${name} 没有 target`);
    for (const target of targets) {
      const node = workflow[String(target.node)];
      if (!node) throw new Error(`映射 ${name}: 节点 ${target.node} 不存在于工作流`);
      if (!Object.hasOwn(node.inputs ?? {}, target.input)) {
        throw new Error(`映射 ${name}: 节点 ${target.node}(${node.class_type}) 没有输入 ${target.input}`);
      }
    }
  }
}

function injectParams(workflow, mapping, params) {
  const next = structuredClone(workflow);
  const applied = [];
  for (const [name, targets] of Object.entries(mapping.params ?? {})) {
    const value = params[name];
    if (value === undefined || value === null) continue;
    for (const target of targets) {
      next[String(target.node)].inputs[target.input] = value;
      applied.push(`${name} → [${target.node}].${target.input} = ${JSON.stringify(value)}`);
    }
  }
  return { workflow: next, applied };
}

function findPlaceholders(value, pointer = "$", found = []) {
  if (typeof value === "string") {
    if (/__[A-Z0-9_]+__/.test(value)) found.push(`${pointer}: ${value}`);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => findPlaceholders(item, `${pointer}[${index}]`, found));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) findPlaceholders(item, `${pointer}.${key}`, found);
  }
  return found;
}

async function installedCheckpoints(baseUrl) {
  const { response, text } = await request(`${baseUrl}/object_info/CheckpointLoaderSimple`);
  if (!response.ok) throw new Error(`无法读取 /object_info (HTTP ${response.status}): ${text.slice(0, 300)}`);
  const payload = JSON.parse(text);
  return payload?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
}

function pickCheckpoint(requested, installed) {
  if (!installed.length) throw new Error("ComfyUI 没有安装任何 checkpoint（models/checkpoints 为空）");
  if (requested) {
    if (!installed.includes(requested)) {
      throw new Error(`检查点 "${requested}" 未安装。已安装:\n  ${installed.join("\n  ")}`);
    }
    return requested;
  }
  const preferred = installed.find((name) => !/ltx|wan|video|svd|animatediff/i.test(name));
  return preferred ?? installed[0];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectOutputFiles(outputs) {
  const files = [];
  for (const [nodeId, node] of Object.entries(outputs ?? {})) {
    for (const kind of ["images", "gifs", "videos"]) {
      for (const entry of node?.[kind] ?? []) {
        if (!entry?.filename) continue;
        if (entry.type && entry.type !== "output") continue;
        files.push({ nodeId, kind, ...entry });
      }
    }
  }
  return files;
}

async function waitForOutput(baseUrl, promptId, timeoutMs, pollMs) {
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待 ComfyUI 超时 (${timeoutMs}ms)。prompt_id=${promptId}；可调大 --timeout`);
    }
    const { response, json } = await request(`${baseUrl}/history/${promptId}`);
    if (response.ok && json && json[promptId]) {
      const entry = json[promptId];
      const status = entry.status ?? {};
      if (status.status_str === "error") {
        const detail = (status.messages ?? [])
          .map(([kind, data]) => {
            const message = data?.exception_message ?? data?.message ?? "";
            return message ? `${kind}: ${String(message).trim()}` : "";
          })
          .filter(Boolean)
          .join("; ");
        throw new Error(`ComfyUI 执行失败: ${detail || "未知错误"}`);
      }
      const files = collectOutputFiles(entry.outputs);
      if (files.length) return { file: files[0], outputs: entry.outputs };
    }
    await sleep(pollMs);
  }
}

async function downloadImage(baseUrl, file, outPath) {
  const query = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  const response = await fetch(`${baseUrl}/view?${query}`).catch((error) => {
    throw new Error(`无法连接 ${baseUrl}/view: ${error.cause?.code ?? error.cause?.message ?? error.message}`, { cause: error });
  });
  if (!response.ok) throw new Error(`下载图片失败 (HTTP ${response.status})`);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buffer);
  return buffer.length;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const config = resolveOptions(options);
  const { mapping, workflow, workflowPath } = loadWorkflow(path.join(HERE, "mapping.json"));

  let releaseLock = () => {};
  if (config.lock && !config.dryRun) releaseLock = acquireLock(LOCK_PATH);

  try {
    // dry-run 不强制依赖服务端；真实运行必须解析出已安装的检查点。
    let checkpoint = config.checkpoint;
    if (!checkpoint) {
      try {
        checkpoint = pickCheckpoint(config.checkpoint, await installedCheckpoints(config.baseUrl));
      } catch (error) {
        if (!config.dryRun) throw error;
        checkpoint = "<auto:first-installed>";
        console.error(`⚠ dry-run 无法连接 ComfyUI，检查点保留占位: ${error.message}`);
      }
    } else if (!config.dryRun) {
      checkpoint = pickCheckpoint(checkpoint, await installedCheckpoints(config.baseUrl));
    }

    const params = {
      checkpoint,
      negative: config.negative,
      prompt: config.prompt,
      width: config.width,
      height: config.height,
      seed: config.seed,
      steps: config.steps,
      cfg: config.cfg,
      sampler: config.sampler,
      scheduler: config.scheduler,
      prefix: config.prefix,
    };

    verifyMapping(workflow, mapping);
    const { workflow: injected, applied } = injectParams(workflow, mapping, params);
    const placeholders = findPlaceholders(injected);
    if (placeholders.length) throw new Error(`工作流仍有未替换的占位符:\n  ${placeholders.join("\n  ")}`);

    if (config.dryRun) {
      console.error(`工作流: ${workflowPath}`);
      console.error(applied.join("\n"));
      console.log(JSON.stringify(injected, null, 2));
      return;
    }

    const clientId = crypto.randomUUID();
    const { response, text, json } = await request(`${config.baseUrl}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: injected, client_id: clientId }),
    });
    if (!response.ok) {
      const details = formatPromptError(json) || text.slice(0, 800);
      throw new Error(`ComfyUI 拒绝了工作流 (HTTP ${response.status}):\n${details}`);
    }
    const promptId = json?.prompt_id;
    if (!promptId) throw new Error(`ComfyUI 未返回 prompt_id: ${text.slice(0, 300)}`);
    console.error(`▶ 已入队 prompt_id=${promptId}（串行等待中，${config.width}x${config.height} / ${config.steps} steps）`);

    const started = Date.now();
    const { file } = await waitForOutput(config.baseUrl, promptId, config.timeoutMs, config.pollMs);
    const outPath = config.out ?? path.join(SKILL_ROOT, "out", `blank-${config.seed}-${Date.now()}.png`);
    const bytes = await downloadImage(config.baseUrl, file, outPath);

    console.log(
      JSON.stringify(
        {
          ok: true,
          promptId,
          image: path.relative(process.cwd(), outPath) || outPath,
          bytes,
          width: config.width,
          height: config.height,
          steps: config.steps,
          sampler: config.sampler,
          checkpoint,
          seed: config.seed,
          elapsedMs: Date.now() - started,
        },
        null,
        2,
      ),
    );
  } finally {
    releaseLock();
  }
}

main().catch((error) => {
  console.error(`✖ ${error.message}`);
  process.exitCode = 1;
});
