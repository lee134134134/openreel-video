import * as fs from "node:fs";
import * as path from "node:path";
import type { ComfyObjectInfo } from "./models";

/**
 * Minimal ComfyUI HTTP client (localhost by default).
 *
 * Only the public API is used — `/system_stats`, `/prompt`, `/history/{id}`,
 * `/view` and `/upload/image` — so it works with stock ComfyUI and with
 * portable/desktop builds. Workflows stay on disk as API-format JSON.
 */

export interface ComfyUiConfig {
  baseUrl: string;
  workflowDir: string;
  t2iWorkflow: string;
  refWorkflow?: string;
  img2imgWorkflow?: string;
  i2vWorkflow?: string;
  flf2vWorkflow?: string;
  timeoutMs: number;
  pollIntervalMs: number;
  steps: number;
  cfg: number;
}

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|gif)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resolveWorkflowDir(configured?: string): string {
  if (configured && configured.trim()) return path.resolve(configured.trim());
  const candidates = [
    path.resolve(process.cwd(), "comfy-workflows"),
    path.resolve(process.cwd(), "apps/server/comfy-workflows"),
    path.resolve(__dirname, "../../../comfy-workflows"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[2];
}

function workflowPath(dir: string, configured: string | undefined, fallback: string): string {
  const name = configured?.trim() || fallback;
  return path.isAbsolute(name) ? name : path.resolve(dir, name);
}

function optionalWorkflow(dir: string, configured: string | undefined, fallback: string): string | undefined {
  const resolved = workflowPath(dir, configured, fallback);
  return fs.existsSync(resolved) ? resolved : undefined;
}

/**
 * Enabled explicitly (`COMFYUI_BASE_URL`, `COMFYUI_ENABLED=1`) or by selecting
 * the local provider (`VIDEOGEN_PROVIDER=comfyui`). Never enabled implicitly,
 * so a machine without ComfyUI keeps its previous cloud/local fallback chain.
 */
export function readComfyUiConfig(
  env: Record<string, string | undefined> = process.env,
): ComfyUiConfig | undefined {
  const baseUrlRaw = String(env.COMFYUI_BASE_URL ?? "").trim();
  const enabled = Boolean(baseUrlRaw) || truthy(env.COMFYUI_ENABLED) || String(env.VIDEOGEN_PROVIDER ?? "").toLowerCase() === "comfyui";
  if (!enabled) return undefined;
  const baseUrl = (baseUrlRaw || "http://127.0.0.1:8188").replace(/\/+$/, "");
  const workflowDir = resolveWorkflowDir(env.COMFYUI_WORKFLOW_DIR);
  return {
    baseUrl,
    workflowDir,
    t2iWorkflow: workflowPath(workflowDir, env.COMFYUI_T2I_WORKFLOW, "t2i-sdxl.json"),
    refWorkflow: optionalWorkflow(workflowDir, env.COMFYUI_REF_WORKFLOW, "t2i-ref-ipadapter.json"),
    // Core-node image-to-image reference path: works without the IPAdapter plugin.
    img2imgWorkflow: optionalWorkflow(workflowDir, env.COMFYUI_IMG2IMG_WORKFLOW, "t2i-img2img.json"),
    // Prefer the local LTX-Video templates: they run on the installed local
    // checkpoint without requiring Wan weights. Wan remains an explicit override.
    i2vWorkflow: optionalWorkflow(workflowDir, env.COMFYUI_I2V_WORKFLOW, "i2v-ltx.json"),
    flf2vWorkflow: optionalWorkflow(workflowDir, env.COMFYUI_FLF2V_WORKFLOW, "flf2v-ltx.json"),
    timeoutMs: clamp(Number(env.COMFYUI_TIMEOUT_MS) || 1_200_000, 10_000, 7_200_000),
    pollIntervalMs: clamp(Number(env.COMFYUI_POLL_INTERVAL_MS) || 1_500, 250, 30_000),
    steps: clamp(Number(env.COMFYUI_STEPS) || 24, 1, 150),
    cfg: clamp(Number(env.COMFYUI_CFG) || 6, 0, 30),
  };
}

interface ComfyOutputFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

export interface ComfyRunResult {
  path: string;
  kind: "video" | "image";
  files: string[];
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function outputFiles(outputs: unknown): ComfyOutputFile[] {
  const files: ComfyOutputFile[] = [];
  for (const node of Object.values(obj(outputs))) {
    const nodeObj = obj(node);
    for (const key of ["images", "gifs", "videos"] as const) {
      const list = nodeObj[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const item = obj(entry);
        const filename = String(item.filename ?? "").trim();
        if (!filename) continue;
        const type = item.type === undefined ? undefined : String(item.type);
        if (type && type !== "output") continue;
        files.push({
          filename,
          subfolder: item.subfolder ? String(item.subfolder) : undefined,
          type,
        });
      }
    }
  }
  return files;
}

/**
 * Turn ComfyUI's validation payload into one readable line. The raw 400 body is
 * a nested `node_errors` blob; the actionable part is which node/input failed,
 * what value was sent and which values are installed.
 */
export function promptErrorText(text: string): string {
  let payload: Record<string, unknown>;
  try {
    payload = obj(JSON.parse(text));
  } catch {
    return text.slice(0, 800);
  }
  const error = obj(payload.error);
  const lines: string[] = [];
  for (const [nodeId, value] of Object.entries(obj(payload.node_errors))) {
    const node = obj(value);
    const classType = String(node.class_type ?? "").trim();
    const errors = Array.isArray(node.errors) ? node.errors : [];
    for (const entry of errors) {
      const err = obj(entry);
      const extra = obj(err.extra_info);
      const inputName = String(extra.input_name ?? "").trim();
      const received = extra.received_value;
      const config = extra.input_config;
      const options = Array.isArray(config) && Array.isArray(config[0])
        ? (config[0] as unknown[]).map(String)
        : Array.isArray(config)
          ? config.map(String)
          : [];
      const bits = [
        `节点 ${nodeId}${classType ? ` (${classType})` : ""}${inputName ? `.${inputName}` : ""}`,
        String(err.message ?? err.type ?? "校验失败"),
        received !== undefined ? `当前值 "${String(received)}"` : "",
        options.length
          ? `可选: ${options.slice(0, 12).join(", ")}${options.length > 12 ? " …" : ""}`
          : "",
      ].filter(Boolean);
      lines.push(bits.join("，"));
    }
  }
  if (lines.length) return lines.join("；").slice(0, 1_200);
  const head = [error.type, error.message, error.details]
    .filter((part) => typeof part === "string" && part)
    .join(": ");
  return (head || text).slice(0, 1_200);
}

function historyEntry(payload: Record<string, unknown>, promptId: string): Record<string, unknown> | undefined {
  const direct = obj(payload[promptId]);
  if (Object.keys(direct).length) return direct;
  if (payload.outputs || payload.status) return payload;
  return undefined;
}

export class ComfyUiClient {
  constructor(readonly config: ComfyUiConfig) {}

  private objectInfoCache?: { at: number; value: ComfyObjectInfo };

  private url(pathname: string): string {
    return `${this.config.baseUrl}/${pathname.replace(/^\/+/, "")}`;
  }

  /**
   * Cached `/object_info`: installed node classes and the model files each
   * loader accepts. Workflows are validated against it before submission so a
   * missing model produces a readable error (or an automatic substitution)
   * instead of ComfyUI's opaque `value_not_in_list` rejection.
   */
  async objectInfo(ttlMs = 60_000): Promise<ComfyObjectInfo> {
    if (this.objectInfoCache && Date.now() - this.objectInfoCache.at < ttlMs) {
      return this.objectInfoCache.value;
    }
    const res = await fetch(this.url("object_info"), {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`ComfyUI object_info 查询失败 ${res.status}`);
    const value = obj(await res.json()) as ComfyObjectInfo;
    this.objectInfoCache = { at: Date.now(), value };
    return value;
  }

  async health(): Promise<boolean> {
    try {
      const res = await fetch(this.url("system_stats"), {
        signal: AbortSignal.timeout(2_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async uploadImage(filePath: string): Promise<string> {
    return this.uploadFile(filePath, "image/png");
  }

  /** Audio uses the same ComfyUI upload endpoint; the mime type differs. */
  async uploadAudio(filePath: string): Promise<string> {
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === ".wav" ? "audio/wav" : ext === ".m4a" ? "audio/mp4" : "audio/mpeg";
    return this.uploadFile(filePath, mime);
  }

  private async uploadFile(filePath: string, mime: string): Promise<string> {
    if (!fs.existsSync(filePath)) throw new Error(`ComfyUI 上传失败，文件不存在: ${filePath}`);
    const bytes = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("image", new Blob([bytes], { type: mime }), path.basename(filePath));
    form.append("overwrite", "true");
    const res = await fetch(this.url("upload/image"), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 120_000)),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ComfyUI 上传文件失败 ${res.status}: ${text.slice(0, 400)}`);
    let payload: Record<string, unknown>;
    try {
      payload = obj(JSON.parse(text));
    } catch {
      throw new Error(`ComfyUI 上传响应不是 JSON: ${text.slice(0, 300)}`);
    }
    const name = String(payload.name ?? "").trim();
    if (!name) throw new Error("ComfyUI 上传响应缺少 name");
    const subfolder = String(payload.subfolder ?? "").trim();
    return subfolder ? `${subfolder}/${name}` : name;
  }

  async run(
    workflow: Record<string, unknown>,
    outputPath: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<ComfyRunResult> {
    const clientId = `openreel-${crypto.randomUUID()}`;
    const create = await fetch(this.url("prompt"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
      signal: AbortSignal.timeout(120_000),
    });
    const createText = await create.text();
    if (!create.ok) {
      throw new Error(`ComfyUI 工作流被拒绝 ${create.status}: ${promptErrorText(createText)}`);
    }
    let created: Record<string, unknown>;
    try {
      created = obj(JSON.parse(createText));
    } catch {
      throw new Error(`ComfyUI /prompt 响应不是 JSON: ${createText.slice(0, 300)}`);
    }
    const promptId = String(created.prompt_id ?? created.promptId ?? "").trim();
    if (!promptId) throw new Error("ComfyUI 未返回 prompt_id");

    const deadline = Date.now() + (opts.timeoutMs ?? this.config.timeoutMs);
    for (;;) {
      if (Date.now() > deadline) throw new Error("ComfyUI 生成超时");
      await sleep(this.config.pollIntervalMs);
      const poll = await fetch(this.url(`history/${encodeURIComponent(promptId)}`), {
        signal: AbortSignal.timeout(Math.max(10_000, this.config.pollIntervalMs + 10_000)),
      });
      if (!poll.ok) throw new Error(`ComfyUI 历史查询失败 ${poll.status}`);
      const payload = obj(await poll.json());
      const entry = historyEntry(payload, promptId);
      if (!entry) continue;
      const status = obj(entry.status);
      const statusStr = String(status.status_str ?? status.status ?? "").toLowerCase();
      if (statusStr === "error") {
        const messages = Array.isArray(status.messages)
          ? status.messages.map((message) => JSON.stringify(message)).join(" | ")
          : "";
        throw new Error(`ComfyUI 生成失败: ${(messages || statusStr).slice(0, 1_200)}`);
      }
      const files = outputFiles(entry.outputs);
      if (!files.length) {
        if (status.completed === true || statusStr === "success") {
          throw new Error("ComfyUI 任务完成但没有输出文件");
        }
        continue;
      }
      return this.download(files, outputPath);
    }
  }

  private async download(files: ComfyOutputFile[], outputPath: string): Promise<ComfyRunResult> {
    const primary = files.find((file) => VIDEO_EXT.test(file.filename)) ?? files[0];
    const primaryIsVideo = VIDEO_EXT.test(primary.filename);
    const imageFiles = files.filter((file) => IMAGE_EXT.test(file.filename));
    const sequence = !primaryIsVideo && imageFiles.length > 1 ? imageFiles : [primary];

    const dir = path.dirname(outputPath);
    fs.mkdirSync(dir, { recursive: true });
    const ext = path.extname(primary.filename) || (primaryIsVideo ? ".mp4" : ".png");
    const base = path.basename(outputPath, path.extname(outputPath));
    const saved: string[] = [];

    for (const [index, file] of sequence.entries()) {
      const target = sequence.length === 1
        ? path.join(dir, `${base}${path.extname(file.filename) || ext}`)
        : path.join(dir, `${base}-${String(index).padStart(4, "0")}${path.extname(file.filename) || ext}`);
      await this.fetchFile(file, target);
      saved.push(target);
    }

    const first = saved[0];
    if (!first) throw new Error("ComfyUI 没有下载到任何输出文件");
    return {
      path: first,
      kind: primaryIsVideo ? "video" : "image",
      files: saved,
    };
  }

  private async fetchFile(file: ComfyOutputFile, target: string): Promise<void> {
    const params = new URLSearchParams({ filename: file.filename, type: file.type || "output" });
    if (file.subfolder) params.set("subfolder", file.subfolder);
    const res = await fetch(this.url(`view?${params.toString()}`), {
      signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 300_000)),
    });
    if (!res.ok) throw new Error(`ComfyUI 输出下载失败 ${res.status}: ${file.filename}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length) throw new Error(`ComfyUI 输出为空: ${file.filename}`);
    fs.writeFileSync(target, bytes);
  }
}
