const SERVER_URL_KEY = "openreel-server-url";
const ENV_SERVER_URL = (import.meta as any).env?.VITE_OPENREEL_SERVER_URL as string | undefined;
// In docker we serve web+api same-origin via nginx and set VITE_OPENREEL_SERVER_URL=/api.
const DEFAULT_SERVER_URL = (ENV_SERVER_URL && ENV_SERVER_URL.trim()) || "http://localhost:4000";

export type ReadinessState = "ready" | "degraded" | "unavailable" | "unknown";

export interface CapabilityCheck {
  id: string;
  state: ReadinessState;
  requiredFor: string[];
  message?: string;
}

export interface ServerHealth {
  /** Liveness: server responded. */
  ok: boolean;
  /** Readiness: required dependencies for core workflows are available. */
  ready?: boolean;
  status?: ReadinessState;
  checkedAt?: string;
  app?: string;
  ffmpeg?: boolean;
  db?: boolean;
  dataDir?: string;
  pluginDir?: string;
  capabilities?: CapabilityCheck[];
  llm?: { baseUrl?: string; model?: string; keyConfigured?: boolean };
  modelCount?: number;
  message?: string;
}

export interface ServerModel {
  id: string;
  name?: string;
}

export class ServerApiError extends Error {
  readonly code?: string;

  constructor(
    message: string,
    readonly status: number,
    /** Parsed JSON error body (e.g. version_conflict details) when available. */
    readonly details?: unknown,
    code?: string,
  ) {
    super(message);
    this.name = "ServerApiError";
    this.code = code;
  }
}

export function getServerUrl(): string {
  if (typeof window === "undefined") return normalizeServerUrl(DEFAULT_SERVER_URL);
  const saved = typeof window !== "undefined" ? window.localStorage.getItem(SERVER_URL_KEY) : null;
  // If an env-forced relative URL is configured (docker same-origin), prefer it unless user explicitly set one.
  if (ENV_SERVER_URL && ENV_SERVER_URL.trim() && (!saved || saved === "http://localhost:4000")) {
    return normalizeServerUrl(ENV_SERVER_URL);
  }
  return normalizeServerUrl(saved || DEFAULT_SERVER_URL);
}

export function setServerUrl(value: string): string {
  const normalized = normalizeServerUrl(value);
  if (typeof window !== "undefined") {
    window.localStorage.setItem(SERVER_URL_KEY, normalized);
  }
  return normalized;
}

export function resolveServerUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const apiPath = path.startsWith("/api/") ? path : `/api/${path.replace(/^\/+/, "")}`;
  const base = getServerUrl();
  // Support same-origin relative base like "/api" (docker nginx proxy)
  if (base.startsWith("/")) {
    // base already is "/api" -> avoid /api/api/...
    if (base === "/api" || base === "/api/") return apiPath;
    return `${base.replace(/\/+$/, "")}${apiPath.replace(/^\/api/, "")}`;
  }
  return `${base}${apiPath}`;
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(resolveServerUrl(path), { ...init, headers });
  } catch (error) {
    if (isNetworkError(error)) {
      // Chrome only says "Failed to fetch"; name the unreachable server instead.
      throw new ServerApiError(describeConnectionError(error), 0);
    }
    throw error;
  }
  if (!response.ok) {
    const { detail, body, code } = await readErrorDetail(response);
    throw new ServerApiError(detail || `服务器请求失败 (${response.status})`, response.status, body, code);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function testServerConnection(): Promise<ServerHealth> {
  try {
    const health = await apiRequest<ServerHealth>("/health");
    let modelCount: number | undefined;
    try {
      modelCount = (await getServerModels()).length;
    } catch {
      // Health remains useful when the model gateway is not configured.
    }
    return { ...health, ok: health.ok !== false, modelCount };
  } catch (error) {
    return {
      ok: false,
      ffmpeg: false,
      llm: { keyConfigured: false },
      modelCount: 0,
      message: describeConnectionError(error),
    };
  }
}

/** A browser-level network failure (DNS, refused connection, CORS, offline). */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : "";
  return /failed to fetch|fetch failed|networkerror|load failed/i.test(message);
}

/** Human-readable connection failure; never surfaces the opaque "Failed to fetch". */
export function describeConnectionError(error: unknown): string {
  if (isNetworkError(error)) {
    return `无法连接 ${getServerUrl()}（请确认 API 服务已启动）`;
  }
  return error instanceof Error ? error.message : "无法连接服务器";
}

export interface ServerConnection {
  baseUrl: string;
  model: string;
  freeModel: string | null;
  freeModels: string[];
  keyConfigured: boolean;
  fallback: { baseUrl: string; model: string; keyConfigured: boolean } | null;
}

/** The free OpenCode Go model the server picked automatically. */
export async function getServerConnection(): Promise<ServerConnection> {
  return apiRequest<ServerConnection>("/llm/connection");
}

export async function getServerModels(): Promise<ServerModel[]> {
  type ModelPayload = ServerModel | string;
  const payload = await apiRequest<ModelPayload[] | { models: ModelPayload[] }>("/llm/models");
  const models = Array.isArray(payload) ? payload : payload.models;
  return (models ?? []).flatMap((model) => {
    if (typeof model === "string") return [{ id: model, name: model }];
    if (model && typeof model.id === "string") return [model];
    return [];
  });
}

function normalizeServerUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed || DEFAULT_SERVER_URL;
}

async function readErrorDetail(response: Response): Promise<{ detail: string; body: unknown; code?: string }> {
  try {
    const body = (await response.json()) as { message?: string | string[]; error?: string; code?: string };
    const detail = Array.isArray(body.message) ? body.message.join("；") : body.message || body.error || "";
    const code = typeof body.code === "string" ? body.code : typeof body.error === "string" ? body.error : undefined;
    return { detail, body, code };
  } catch {
    return { detail: "", body: undefined };
  }
}
