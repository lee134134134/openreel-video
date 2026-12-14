import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ComfyMcpConfig } from "../config.ts";
import { createLogger, type Logger } from "../util/log.ts";
import { sleep } from "../util/json.ts";
import { inferModelCategory } from "./models.ts";

export interface ModelSourceSpec {
  url?: string;
  /** Hugging Face repo, e.g. "stabilityai/stable-diffusion-xl-base-1.0". */
  hfRepo?: string;
  filename: string;
  /** Optional subdirectory under models/, e.g. "checkpoints/SDXL". */
  directory?: string;
  sha256?: string;
  sizeBytes?: number;
}

export interface DownloadOptions {
  retries?: number;
  signal?: AbortSignal;
  log?: Logger;
  idleTimeoutMs?: number;
}

export interface DownloadResult {
  ok: boolean;
  filename: string;
  path?: string;
  bytes?: number;
  resumedFrom?: number;
  sha256?: string;
  verified: { size: boolean; sha256?: boolean };
  attempts: number;
  error?: string;
}

const IDLE_TIMEOUT_MS = 120_000;

export function isAllowedDownloadHost(host: string, allowedHosts: string[]): boolean {
  const normalized = host.toLowerCase();
  return allowedHosts.some((allowed) => {
    const item = allowed.toLowerCase();
    return normalized === item || normalized.endsWith(`.${item}`);
  });
}

export function assertAllowedDownloadUrl(url: string, allowedHosts: string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`非法下载 URL: ${url}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`拒绝非 HTTP(S) 下载协议: ${parsed.protocol}`);
  }
  if (!isAllowedDownloadHost(parsed.hostname, allowedHosts)) {
    throw new Error(`下载主机 ${parsed.hostname} 不在白名单（COMFYUI_DOWNLOAD_ALLOW_HOSTS: ${allowedHosts.join(", ")}）`);
  }
  return parsed;
}

/** Redirect HF traffic to the configured mirror (HF_ENDPOINT), keeping the path. */
export function applyHfMirror(url: string, hfEndpoint?: string): string {
  if (!hfEndpoint?.trim()) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!/(^|\.)huggingface\.co$/i.test(parsed.hostname)) return url;
  const endpoint = new URL(hfEndpoint.includes("://") ? hfEndpoint : `https://${hfEndpoint}`);
  return new URL(`${parsed.pathname}${parsed.search}`, endpoint).toString();
}

export function resolveDownloadUrl(spec: ModelSourceSpec, hfEndpoint?: string): string {
  if (spec.url?.trim()) return applyHfMirror(spec.url.trim(), hfEndpoint);
  if (spec.hfRepo?.trim()) {
    const file = spec.filename
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");
    const endpoint = hfEndpoint?.trim()
      ? hfEndpoint.includes("://")
        ? hfEndpoint
        : `https://${hfEndpoint}`
      : "https://huggingface.co";
    const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
    return new URL(`${spec.hfRepo.replace(/^\/+|\/+$/g, "")}/resolve/main/${file}`, base).toString();
  }
  throw new Error(`模型 ${spec.filename} 缺少下载地址：请提供 url 或 hfRepo（可在 model-sources.json 中配置）`);
}

/** Keep only safe relative segments; never allow absolute paths or `..`. */
export function safeModelRelPath(relPath: string): string {
  const segments = String(relPath ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map((segment) => segment.replace(/[^A-Za-z0-9._ -]/g, "_"));
  if (!segments.length) throw new Error(`非法模型文件路径: ${relPath}`);
  return segments.join("/");
}

export function resolveModelTarget(modelsDir: string | undefined, spec: ModelSourceSpec): string {
  if (!modelsDir) throw new Error("未找到 ComfyUI models 目录：请设置 COMFYUI_MODELS_DIR 或 COMFYUI_DIR");
  const root = path.resolve(modelsDir);
  const categoryDir = spec.directory ? safeModelRelPath(spec.directory) : inferModelCategory(spec.filename);
  const target = path.resolve(root, categoryDir, safeModelRelPath(spec.filename));
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error(`模型目标路径越界: ${target}`);
  return target;
}

class DownloadValidationError extends Error {}

function hfHost(host: string): boolean {
  return /(^|\.)(huggingface\.co|hf-mirror\.com)$/i.test(host);
}

async function hashFile(file: string, hash: crypto.Hash): Promise<number> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      hash.update(buffer);
    });
    stream.on("end", () => resolve(bytes));
    stream.on("error", reject);
  });
}

export class ModelDownloader {
  private readonly config: ComfyMcpConfig;
  private readonly log: Logger;

  constructor(config: ComfyMcpConfig, log: Logger = createLogger("downloader")) {
    this.config = config;
    this.log = log;
  }

  async download(spec: ModelSourceSpec, options: DownloadOptions = {}): Promise<DownloadResult> {
    const retries = Math.max(0, options.retries ?? 3);
    const log = options.log ?? this.log;
    let lastError = "";
    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      try {
        return await this.attempt(spec, { ...options, log });
      } catch (error) {
        lastError = String((error as Error)?.message ?? error);
        if (error instanceof DownloadValidationError) {
          return { ok: false, filename: spec.filename, verified: { size: false }, attempts: attempt, error: lastError };
        }
        if (options.signal?.aborted) {
          return { ok: false, filename: spec.filename, verified: { size: false }, attempts: attempt, error: "已取消" };
        }
        if (attempt <= retries) {
          log(`下载 ${spec.filename} 失败（第 ${attempt} 次），重试: ${lastError.slice(0, 200)}`);
          await sleep(Math.min(15_000, 1_500 * 2 ** (attempt - 1)));
        }
      }
    }
    return { ok: false, filename: spec.filename, verified: { size: false }, attempts: retries + 1, error: lastError };
  }

  private async attempt(spec: ModelSourceSpec, options: DownloadOptions & { log: Logger }): Promise<DownloadResult> {
    const url = resolveDownloadUrl(spec, this.config.hfEndpoint);
    const initial = assertAllowedDownloadUrl(url, this.config.downloadAllowHosts);
    const target = resolveModelTarget(this.config.modelsDir, spec);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const part = `${target}.part`;
    let existing = fs.existsSync(part) ? fs.statSync(part).size : 0;

    const headers: Record<string, string> = { "User-Agent": "openreel-comfyui-mcp/0.1" };
    if (this.config.hfToken && hfHost(initial.hostname)) headers.Authorization = `Bearer ${this.config.hfToken}`;
    if (existing > 0) headers.Range = `bytes=${existing}-`;

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let idle = setTimeout(() => controller.abort(), options.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    idle.unref?.();
    const resetIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), options.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
      idle.unref?.();
    };

    try {
      const response = await this.request(url, headers, controller.signal);
      if (response.status === 416 && existing > 0) {
        const expected = response.headers.get("content-range")?.match(/bytes \*\/(\d+)/);
        if (expected && Number(expected[1]) !== existing) {
          fs.rmSync(part, { force: true });
          throw new Error(`断点文件 ${existing} 字节与服务器文件 ${expected[1]} 字节不一致，已删除，请重试`);
        }
        const verify = await this.verifyExisting(part, spec);
        if (verify.ok) {
          fs.renameSync(part, target);
          return {
            ok: true,
            filename: spec.filename,
            path: target,
            bytes: existing,
            resumedFrom: existing,
            sha256: verify.sha256,
            verified: { size: verify.size, ...(spec.sha256 ? { sha256: true } : {}) },
            attempts: 1,
          };
        }
        fs.rmSync(part, { force: true });
        throw new Error("断点文件校验失败，已删除，请重试");
      }
      if (!response.ok && response.status !== 206) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
      }

      let total: number | undefined;
      let append = false;
      const requestedFrom = existing;
      if (response.status === 206) {
        const match = response.headers.get("content-range")?.match(/bytes (\d+)-(\d+)\/(\d+|\*)/);
        if (match && Number(match[1]) === requestedFrom) {
          append = true;
          if (match[3] !== "*") total = Number(match[3]);
        }
      }
      if (requestedFrom > 0 && response.status === 206 && !append) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `断点续传范围不匹配：本地 ${requestedFrom} 字节，服务器返回 ${response.headers.get("content-range") ?? "未知"}`,
        );
      }
      if (!append) existing = 0;
      const contentLength = Number(response.headers.get("content-length"));
      if (total === undefined && Number.isFinite(contentLength) && contentLength > 0) {
        total = contentLength + existing;
      }

      const hash = crypto.createHash("sha256");
      let written = existing;
      if (append && existing > 0) await hashFile(part, hash);

      const body = response.body;
      if (!body) throw new Error("下载响应没有 body");
      const meter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          hash.update(chunk);
          written += chunk.length;
          resetIdle();
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]),
        meter,
        fs.createWriteStream(part, { flags: append ? "a" : "w" }),
      );

      if (total !== undefined && written !== total) {
        throw new Error(`下载不完整：${written}/${total} 字节（断点已保留，可续传）`);
      }
      if (spec.sizeBytes !== undefined && written !== spec.sizeBytes) {
        fs.rmSync(part, { force: true });
        throw new DownloadValidationError(`文件大小校验失败：期望 ${spec.sizeBytes}，实际 ${written}`);
      }
      const sha256 = hash.digest("hex");
      if (spec.sha256 && sha256.toLowerCase() !== spec.sha256.toLowerCase()) {
        fs.rmSync(part, { force: true });
        throw new DownloadValidationError(`SHA256 校验失败：期望 ${spec.sha256}，实际 ${sha256}`);
      }
      fs.renameSync(part, target);
      options.log(`模型下载完成: ${target} (${written} 字节)`);
      return {
        ok: true,
        filename: spec.filename,
        path: target,
        bytes: written,
        resumedFrom: existing || undefined,
        sha256,
        verified: { size: true, ...(spec.sha256 ? { sha256: true } : {}) },
        attempts: 1,
      };
    } finally {
      clearTimeout(idle);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Manual redirect handling so every hop is checked against the host allowlist. */
  private async request(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; hop <= 5; hop += 1) {
      assertAllowedDownloadUrl(current, this.config.downloadAllowHosts);
      // Never forward the HF token to a host that is not Hugging Face
      // (redirects may point at a CDN or another allowlisted host).
      const hopHeaders = { ...headers };
      if (!hfHost(new URL(current).hostname)) delete hopHeaders.Authorization;
      const response = await fetch(current, { headers: hopHeaders, redirect: "manual", signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      await response.body?.cancel().catch(() => undefined);
      current = new URL(location, current).toString();
    }
    throw new Error("下载重定向次数过多");
  }

  private async verifyExisting(file: string, spec: ModelSourceSpec): Promise<{ ok: boolean; size: boolean; sha256?: string }> {
    const size = fs.statSync(file).size;
    if (spec.sizeBytes !== undefined && size !== spec.sizeBytes) return { ok: false, size: false };
    const hash = crypto.createHash("sha256");
    await hashFile(file, hash);
    const sha256 = hash.digest("hex");
    if (spec.sha256 && sha256.toLowerCase() !== spec.sha256.toLowerCase()) return { ok: false, size: true, sha256 };
    return { ok: true, size: true, sha256 };
  }
}
