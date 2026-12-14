import * as fs from "node:fs";
import * as path from "node:path";
import { obj, sleep } from "../util/json.ts";

export interface ComfyObjectInfoNode {
  input?: {
    required?: Record<string, unknown>;
    optional?: Record<string, unknown>;
  };
  output?: unknown;
  output_name?: unknown;
}

export type ComfyObjectInfo = Record<string, ComfyObjectInfoNode>;

export interface ComfyOutputFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

export interface ComfyRunResult {
  primary: string;
  files: string[];
  kind: "image" | "video" | "audio" | "other";
}

export interface ComfyHttpClientOptions {
  baseUrl: string;
  requestTimeoutMs?: number;
  pollIntervalMs?: number;
}

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|gif)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const AUDIO_EXT = /\.(wav|mp3|flac|ogg|m4a)$/i;

export function outputFiles(outputs: unknown): ComfyOutputFile[] {
  const files: ComfyOutputFile[] = [];
  for (const node of Object.values(obj(outputs))) {
    const nodeObj = obj(node);
    for (const key of ["images", "gifs", "videos", "audio"] as const) {
      const list = nodeObj[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const item = obj(entry);
        const filename = String(item.filename ?? "").trim();
        if (!filename) continue;
        const type = item.type === undefined ? undefined : String(item.type);
        if (type && type !== "output" && type !== "temp") continue;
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

function historyEntry(payload: Record<string, unknown>, promptId: string): Record<string, unknown> | undefined {
  const direct = obj(payload[promptId]);
  if (Object.keys(direct).length) return direct;
  if (payload.outputs || payload.status) return payload;
  return undefined;
}

/** Turn ComfyUI's nested validation payload into one readable line. */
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
    for (const entry of Array.isArray(node.errors) ? node.errors : []) {
      const err = obj(entry);
      const extra = obj(err.extra_info);
      const inputName = String(extra.input_name ?? "").trim();
      const received = extra.received_value;
      const config = extra.input_config;
      const options = Array.isArray(config)
        ? (Array.isArray(config[0]) ? (config[0] as unknown[]) : config).map(String)
        : [];
      const bits = [
        `节点 ${nodeId}${classType ? ` (${classType})` : ""}${inputName ? `.${inputName}` : ""}`,
        String(err.message ?? err.type ?? "校验失败"),
        received !== undefined ? `当前值 "${String(received)}"` : "",
        options.length ? `可选: ${options.slice(0, 12).join(", ")}${options.length > 12 ? " …" : ""}` : "",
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

function mimeFor(filePath: string, fallback: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".flac") return "audio/flac";
  if (ext === ".ogg") return "audio/ogg";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  return fallback;
}

/**
 * Minimal ComfyUI HTTP client. Only public endpoints are used, so it works
 * with stock, portable and desktop builds:
 * `/system_stats`, `/object_info`, `/queue`, `/prompt`, `/history/{id}`,
 * `/view`, `/upload/image` and `/manager/reboot`.
 */
export class ComfyHttpClient {
  readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private objectInfoCache?: { at: number; value: ComfyObjectInfo };

  constructor(options: ComfyHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500;
  }

  url(pathname: string): string {
    return `${this.baseUrl}/${pathname.replace(/^\/+/, "")}`;
  }

  private async fetchJson(pathname: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const response = await fetch(this.url(pathname), {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`ComfyUI ${pathname} 失败 ${response.status}: ${text.slice(0, 500)}`);
    if (!text.trim()) return {};
    try {
      return obj(JSON.parse(text));
    } catch {
      throw new Error(`ComfyUI ${pathname} 响应不是 JSON: ${text.slice(0, 300)}`);
    }
  }

  async health(): Promise<boolean> {
    try {
      const response = await fetch(this.url("system_stats"), { signal: AbortSignal.timeout(2_500) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async systemStats(): Promise<Record<string, unknown>> {
    return this.fetchJson("system_stats", {}, 5_000);
  }

  /** Cached `/object_info`: installed node classes and the model files each loader accepts. */
  async objectInfo(ttlMs = 60_000): Promise<ComfyObjectInfo> {
    if (this.objectInfoCache && Date.now() - this.objectInfoCache.at < ttlMs) {
      return this.objectInfoCache.value;
    }
    const value = (await this.fetchJson("object_info", {}, 60_000)) as ComfyObjectInfo;
    this.objectInfoCache = { at: Date.now(), value };
    return value;
  }

  async queueStatus(): Promise<{ running: number; pending: number }> {
    try {
      const queue = await this.fetchJson("queue", {}, 5_000);
      return {
        running: Array.isArray(queue.queue_running) ? queue.queue_running.length : 0,
        pending: Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0,
      };
    } catch {
      return { running: 0, pending: 0 };
    }
  }

  async uploadImage(filePath: string): Promise<string> {
    return this.uploadFile(filePath, "image/png");
  }

  async uploadAudio(filePath: string): Promise<string> {
    return this.uploadFile(filePath, "audio/mpeg");
  }

  async uploadFile(filePath: string, fallbackMime = "application/octet-stream"): Promise<string> {
    if (!fs.existsSync(filePath)) throw new Error(`ComfyUI 上传失败，文件不存在: ${filePath}`);
    const bytes = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("image", new Blob([bytes], { type: mimeFor(filePath, fallbackMime) }), path.basename(filePath));
    form.append("overwrite", "true");
    const response = await fetch(this.url("upload/image"), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(Math.min(this.requestTimeoutMs, 120_000)),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`ComfyUI 上传文件失败 ${response.status}: ${text.slice(0, 400)}`);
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

  async queuePrompt(workflow: Record<string, unknown>): Promise<string> {
    const clientId = `openreel-${crypto.randomUUID()}`;
    const response = await fetch(this.url("prompt"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`ComfyUI 工作流被拒绝 ${response.status}: ${promptErrorText(text)}`);
    let created: Record<string, unknown>;
    try {
      created = obj(JSON.parse(text));
    } catch {
      throw new Error(`ComfyUI /prompt 响应不是 JSON: ${text.slice(0, 300)}`);
    }
    const promptId = String(created.prompt_id ?? created.promptId ?? "").trim();
    if (!promptId) {
      const nodeErrors = obj(created.node_errors);
      if (Object.keys(nodeErrors).length) throw new Error(`ComfyUI 拒绝了工作流: ${promptErrorText(text)}`);
      throw new Error("ComfyUI 未返回 prompt_id");
    }
    return promptId;
  }

  async history(promptId: string): Promise<Record<string, unknown> | undefined> {
    const payload = await this.fetchJson(`history/${encodeURIComponent(promptId)}`, {}, 30_000);
    return historyEntry(payload, promptId);
  }

  async waitForPrompt(
    promptId: string,
    options: { timeoutMs?: number; onProgress?: (status: { elapsedMs: number; queue: { running: number; pending: number } }) => void } = {},
  ): Promise<{ entry: Record<string, unknown>; outputs: unknown; status: Record<string, unknown> }> {
    const deadline = Date.now() + (options.timeoutMs ?? this.requestTimeoutMs);
    const started = Date.now();
    let lastProgress = 0;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`ComfyUI 生成超时（${Math.round((Date.now() - started) / 1000)}s）`);
      await sleep(this.pollIntervalMs);
      const entry = await this.history(promptId);
      if (entry) {
        const status = obj(entry.status);
        const statusStr = String(status.status_str ?? status.status ?? "").toLowerCase();
        if (statusStr === "error") {
          const messages = Array.isArray(status.messages)
            ? status.messages.map((message) => JSON.stringify(message)).join(" | ")
            : "";
          throw new Error(`ComfyUI 生成失败: ${(messages || statusStr).slice(0, 1_200)}`);
        }
        const files = outputFiles(entry.outputs);
        if (files.length) return { entry, outputs: entry.outputs, status };
        if (status.completed === true || statusStr === "success") {
          throw new Error("ComfyUI 任务完成但没有输出文件");
        }
      }
      const now = Date.now();
      if (options.onProgress && now - lastProgress > 10_000) {
        lastProgress = now;
        options.onProgress({ elapsedMs: now - started, queue: await this.queueStatus() });
      }
    }
  }

  /** Download every output file next to `outputBase` (extension taken from the server). */
  async downloadOutputs(files: ComfyOutputFile[], outputBase: string): Promise<ComfyRunResult> {
    if (!files.length) throw new Error("ComfyUI 没有返回任何输出文件");
    const first = files[0];
    if (!first) throw new Error("ComfyUI 没有返回任何输出文件");
    const primary = files.find((file) => VIDEO_EXT.test(file.filename))
      ?? files.find((file) => AUDIO_EXT.test(file.filename))
      ?? files.find((file) => IMAGE_EXT.test(file.filename))
      ?? first;
    const kind: ComfyRunResult["kind"] = VIDEO_EXT.test(primary.filename)
      ? "video"
      : AUDIO_EXT.test(primary.filename)
        ? "audio"
        : IMAGE_EXT.test(primary.filename)
          ? "image"
          : "other";
    const images = files.filter((file) => IMAGE_EXT.test(file.filename));
    const sequence = kind === "image" && images.length > 1 ? images : [primary];
    const dir = path.dirname(outputBase);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(outputBase, path.extname(outputBase));
    const saved: string[] = [];
    for (const [index, file] of sequence.entries()) {
      const ext = path.extname(file.filename) || (kind === "video" ? ".mp4" : kind === "audio" ? ".wav" : ".png");
      const target = sequence.length === 1
        ? path.join(dir, `${base}${ext}`)
        : path.join(dir, `${base}-${String(index).padStart(4, "0")}${ext}`);
      await this.fetchFile(file, target);
      saved.push(path.resolve(target));
    }
    const primaryPath = saved[0];
    if (!primaryPath) throw new Error("ComfyUI 输出下载失败：没有保存任何文件");
    return { primary: primaryPath, files: saved, kind };
  }

  private async fetchFile(file: ComfyOutputFile, target: string): Promise<void> {
    const params = new URLSearchParams({ filename: file.filename, type: file.type || "output" });
    if (file.subfolder) params.set("subfolder", file.subfolder);
    const response = await fetch(this.url(`view?${params.toString()}`), {
      signal: AbortSignal.timeout(Math.min(this.requestTimeoutMs, 300_000)),
    });
    if (!response.ok) throw new Error(`ComfyUI 输出下载失败 ${response.status}: ${file.filename}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new Error(`ComfyUI 输出为空: ${file.filename}`);
    fs.writeFileSync(target, bytes);
  }

  /** ComfyUI-Manager reboot endpoint, when the manager pack is installed. */
  async managerReboot(): Promise<boolean> {
    for (const method of ["POST", "GET"] as const) {
      try {
        const response = await fetch(this.url("manager/reboot"), {
          method,
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) return true;
      } catch {
        // try the next method
      }
    }
    return false;
  }

  /** Best-effort `/customnode/getmappings` from ComfyUI-Manager. */
  async managerNodeMappings(): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.fetchJson("customnode/getmappings", {}, 15_000);
    } catch {
      return undefined;
    }
  }
}
