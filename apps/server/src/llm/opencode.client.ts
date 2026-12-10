import { Injectable } from "@nestjs/common";
import type { LlmChatMessage, LlmChatRequest, LlmChatResult, LlmStreamChunk, LlmToolDefinition } from "@openreel/plugin-sdk";
import { isFreeModel } from "./opencode-free-models";

const DEFAULT_TIMEOUT_MS = 120_000;

export interface OpencodeAccountConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Free sibling model on the same account, used when the preferred model
   * hits its quota (e.g. `hy4` → `hy4-flash-free` on OpenCode Go). */
  freeModel?: string;
  /** Every free model the account advertises, best first. The client builds
   * one route per model so it can rotate past quota/permission failures. */
  freeModels?: string[];
}

export interface OpencodeClientConfig extends OpencodeAccountConfig {
  /** Secondary account (e.g. the personal free OpenCode account) that takes
   * over when the primary (OpenCode Go) quota is exhausted. */
  fallback?: Partial<OpencodeAccountConfig>;
  /** Additional fallback accounts tried after `fallback`. */
  fallbacks?: Array<Partial<OpencodeAccountConfig>>;
}

export class LlmError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timeoutMs(): number {
  const configured = Number(process.env.OPENCODE_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_TIMEOUT_MS;
}

function retryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function responseError(response: Response): Promise<LlmError> {
  const text = await response.text().catch(() => "");
  return new LlmError(response.status, `LLM gateway ${response.status}: ${text.slice(0, 400)}`);
}

/** Monthly/quota 429s send Retry-After values up to days (e.g. "resets in
 * 16d"). Waiting that long would wedge the request — and a wait beyond the
 * cap cannot make the immediate retry succeed anyway (quota horizon), so
 * skip it entirely and fail fast for caller-side fallback. */
const MAX_RETRY_AFTER_MS = 5_000;

async function waitForRetry(response: Response): Promise<void> {
  const raw = retryAfterMs(response.headers.get("Retry-After"));
  const delay = raw <= MAX_RETRY_AFTER_MS ? raw : 0;
  await new Promise<void>((resolve) => setTimeout(resolve, delay));
}

/** Errors that mean "this route cannot serve right now" — quota exhausted
 * (429), billing required (402), key rejected (401), missing subscription
 * (403) or a model that no longer exists (404). All trigger a switch to the
 * next free model/account instead of surfacing the failure. */
const FAILOVER_STATUSES = new Set([401, 402, 403, 404, 429]);

/** Account-wide failures: every model on this account will fail the same way,
 * so cool the whole account instead of burning one request per model. */
const ACCOUNT_COOLDOWN_STATUSES = new Set([401, 402, 403]);

/** After failing over, probe the primary again after this long so a rate
 * limit (minutes) or a reset monthly quota reactivates it automatically. */
const DEFAULT_FAILOVER_RECOVERY_MS = 600_000;
const DEFAULT_MODEL_COOLDOWN_MS = 60_000;

function failoverRecoveryMs(): number {
  const configured = Number(process.env.OPENCODE_FAILOVER_RECOVERY_MS ?? DEFAULT_FAILOVER_RECOVERY_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_FAILOVER_RECOVERY_MS;
}

function modelCooldownMs(): number {
  const configured = Number(process.env.OPENCODE_MODEL_COOLDOWN_MS ?? DEFAULT_MODEL_COOLDOWN_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MODEL_COOLDOWN_MS;
}

/** True when at least one OpenCode account (resolved or env) is configured. */
export function hasOpencodeCredentials(
  client?: {
    config?: { apiKey?: string };
    fallback?: { apiKey?: string };
    fallbacks?: Array<{ apiKey?: string }>;
  },
): boolean {
  if (client?.config?.apiKey || client?.fallback?.apiKey) return true;
  if (client?.fallbacks?.some((account) => Boolean(account.apiKey))) return true;
  return Boolean(process.env.OPENCODE_API_KEY || process.env.OPENCODE_FALLBACK_API_KEY);
}

interface ModelRoute {
  accountIndex: number;
  model: string;
}

/**
 * OpenCode Zen gateway client ("opencode2 大模型"):
 * OpenAI-compatible POST {baseUrl}/chat/completions, streaming via SSE.
 * The API key is injected server-side and never reaches the browser.
 *
 * The client builds a pool from *every free model on both accounts*. A route
 * is one account + one free model. Quota (429), permission (403), auth (401),
 * billing (402) and retired-model (404) failures rotate to the next route;
 * account-wide failures cool the whole account for the recovery window so the
 * next request does not repeat the same rejection. Successful routes stay
 * sticky for conversation consistency.
 */
@Injectable()
export class OpencodeClient {
  readonly config: OpencodeAccountConfig;
  /** Secondary free account (personal/opencode) used on quota failures. */
  readonly fallback?: OpencodeAccountConfig;
  private readonly accounts: OpencodeAccountConfig[];
  private readonly routes: ModelRoute[];
  private activeRoute = 0;
  private switchedAt = 0;
  /** Account-wide cooldowns after 401/402/403. */
  private readonly accountCooldownUntil: number[];
  /** Per-route cooldowns after 429/404 so one exhausted model is skipped. */
  private readonly modelCooldownUntil = new Map<string, number>();

  constructor(config: OpencodeClientConfig) {
    this.config = {
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: config.model,
      freeModel: config.freeModel,
      freeModels: config.freeModels,
    };
    const extra = [config.fallback, ...(config.fallbacks ?? [])]
      .filter((candidate): candidate is Partial<OpencodeAccountConfig> => Boolean(candidate?.apiKey))
      .map((candidate) => ({
        baseUrl: candidate.baseUrl || config.baseUrl,
        apiKey: String(candidate.apiKey),
        model: candidate.model || config.model,
        freeModel: candidate.freeModel,
        freeModels: candidate.freeModels,
      }));
    this.fallback = extra[0];
    this.accounts = [this.config, ...extra];
    this.accountCooldownUntil = this.accounts.map(() => 0);
    this.routes = this.buildRoutes();
  }

  /** At least one resolved account has a key (env or OpenCode CLI auth store). */
  get keyConfigured(): boolean {
    return this.accounts.some((account) => Boolean(account.apiKey));
  }

  /** Model currently preferred for the next request (after failover). */
  get activeModel(): string {
    return this.routes[this.activeRoute]?.model ?? this.config.model;
  }

  /** Account backing the active route. */
  get activeAccount(): OpencodeAccountConfig {
    const route = this.routes[this.activeRoute];
    return this.accounts[route?.accountIndex ?? 0] ?? this.config;
  }

  async complete(req: LlmChatRequest): Promise<LlmChatResult> {
    const tried = new Set<number>();
    let index = this.selectRoute(req.model);
    for (;;) {
      tried.add(index);
      const route = this.routes[index];
      try {
        const result = await this.completeOnce(this.accounts[route.accountIndex], req, route.model);
        this.activeRoute = index;
        return result;
      } catch (error) {
        const next = this.advanceRoute(index, error);
        if (next === undefined || tried.has(next)) throw error;
        index = next;
      }
    }
  }

  /**
   * Proxy one raw OpenAI-compatible request for callers that keep tool
   * execution in the browser (AI 编辑器). Reuses the same free-model pool,
   * account failover and key isolation as the agent loop.
   */
  async chatRaw(raw: unknown): Promise<unknown> {
    const record = isRecord(raw) ? raw : {};
    const requested = typeof record.model === "string" ? record.model : undefined;
    const tried = new Set<number>();
    let index = this.selectRoute(requested);
    for (;;) {
      tried.add(index);
      const route = this.routes[index];
      try {
        const result = await this.chatRawOnce(this.accounts[route.accountIndex], {
          ...record,
          model: route.model,
        });
        this.activeRoute = index;
        return result;
      } catch (error) {
        const next = this.advanceRoute(index, error);
        if (next === undefined || tried.has(next)) throw error;
        index = next;
      }
    }
  }

  private async chatRawOnce(
    account: OpencodeAccountConfig,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.post(account, "/chat/completions", { ...body, stream: false });
      if (!response.ok) {
        const error = await responseError(response);
        if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
          await waitForRetry(response);
          continue;
        }
        throw error;
      }
      return await response.json();
    }
  }

  private async completeOnce(
    account: OpencodeAccountConfig,
    req: LlmChatRequest,
    model: string,
  ): Promise<LlmChatResult> {
    const body = this.requestBody(account, req, false, model);
    for (let attempt = 0; ; attempt++) {
      const response = await this.post(account, "/chat/completions", body, req.timeoutMs);
      if (!response.ok) {
        const error = await responseError(response);
        const retryable = response.status === 429 || response.status >= 500;
        if (attempt === 0 && retryable) {
          await waitForRetry(response);
          continue;
        }
        throw error;
      }

      const json = (await response.json()) as {
        choices?: Array<{
          message?: { content?: string; tool_calls?: LlmChatResult["toolCalls"] };
          finish_reason?: string;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const choice = json.choices?.[0];
      return {
        content: choice?.message?.content ?? "",
        toolCalls: choice?.message?.tool_calls ?? [],
        finishReason: choice?.finish_reason ?? "stop",
        usage: json.usage
          ? { inputTokens: json.usage.prompt_tokens, outputTokens: json.usage.completion_tokens }
          : undefined,
        raw: json,
      };
    }
  }

  /** Parse OpenAI-style SSE and yield normalized chunks. */
  async *stream(req: LlmChatRequest): AsyncGenerator<LlmStreamChunk, void, undefined> {
    const tried = new Set<number>();
    let index = this.selectRoute(req.model);
    for (;;) {
      tried.add(index);
      const route = this.routes[index];
      const account = this.accounts[route.accountIndex];
      const body = this.requestBody(account, req, true, route.model);
      const response = await this.post(account, "/chat/completions", body, req.timeoutMs);
      if (!response.ok) {
        const error = await responseError(response);
        const next = this.advanceRoute(index, error);
        if (next === undefined || tried.has(next)) {
          yield { type: "error", message: error.message };
          return;
        }
        index = next;
        continue;
      }
      if (!response.body) {
        yield { type: "error", message: "LLM gateway returned an empty stream" };
        return;
      }
      this.activeRoute = index;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const partials = new Map<number, { id: string; name: string; args: string }>();
      let finish: LlmChatResult["finishReason"];

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separator: number;
        while ((separator = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, separator).trim();
          buffer = buffer.slice(separator + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;

          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            // Ignore malformed or unterminated provider events.
            continue;
          }
          if (!isRecord(parsed) || !Array.isArray(parsed.choices)) continue;
          const choice: unknown = parsed.choices[0];
          if (!isRecord(choice)) continue;
          const delta = isRecord(choice.delta) ? choice.delta : {};
          if (typeof delta.content === "string" && delta.content) {
            yield { type: "content", delta: delta.content };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const rawCall of delta.tool_calls) {
              if (!isRecord(rawCall)) continue;
              const parsedIndex = Number(rawCall.index ?? 0);
              const index = Number.isInteger(parsedIndex) && parsedIndex >= 0 ? parsedIndex : 0;
              const fn = isRecord(rawCall.function) ? rawCall.function : {};
              const part = partials.get(index) ?? { id: "", name: "", args: "" };
              if (typeof rawCall.id === "string" && rawCall.id) part.id = rawCall.id;
              if (typeof fn.name === "string" && fn.name && part.name !== fn.name) {
                // Names can be fragmented; an exact repeat is an upstream resend.
                part.name += fn.name;
              }
              const argumentsDelta = typeof fn.arguments === "string" ? fn.arguments : "";
              part.args += argumentsDelta;
              partials.set(index, part);
              yield {
                type: "tool_call_delta",
                index,
                id: part.id || undefined,
                name: part.name || undefined,
                argumentsDelta,
              };
            }
          }
          if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
        }
      }

      // Finalize each tool call once, replacing argument deltas with full JSON.
      for (const [index, part] of partials) {
        yield {
          type: "tool_call_delta",
          index,
          id: part.id || undefined,
          name: part.name || undefined,
          argumentsDelta: part.args,
          final: true,
        };
      }
      yield { type: "finish", finishReason: finish ?? "stop" };
      return;
    }
  }

  /** Build one route per advertised free model. Accounts resolved before
   * discovery still contribute their single configured model so a transient
   * `/models` failure does not disable the LLM. A configured paid fallback
   * model (e.g. NVIDIA NIM) is also included when the account exposes no free
   * models, so an explicit fallback never becomes invisible. */
  private buildRoutes(): ModelRoute[] {
    const routes: ModelRoute[] = [];
    this.accounts.forEach((account, accountIndex) => {
      if (account.freeModels === undefined) {
        if (account.model) routes.push({ accountIndex, model: account.model });
        return;
      }
      for (const model of account.freeModels) {
        if (!model) continue;
        if (routes.some((route) => route.accountIndex === accountIndex && route.model === model)) continue;
        routes.push({ accountIndex, model });
      }
      if (account.freeModels.length === 0 && account.model) {
        if (!routes.some((route) => route.accountIndex === accountIndex && route.model === account.model)) {
          routes.push({ accountIndex, model: account.model });
        }
      }
    });
    if (!routes.length) {
      const model = this.config.freeModel || (isFreeModel(this.config.model) ? this.config.model : "");
      if (model) routes.push({ accountIndex: 0, model });
      else if (this.config.model) routes.push({ accountIndex: 0, model: this.config.model });
    }
    return routes;
  }

  private routeIndexFor(model?: string): number | undefined {
    if (!model) return undefined;
    const index = this.routes.findIndex((route) => route.model === model);
    return index >= 0 ? index : undefined;
  }

  private routeKey(route: ModelRoute): string {
    return `${route.accountIndex}:${route.model}`;
  }

  private routeCoolingUntil(route: ModelRoute): number {
    return Math.max(
      this.accountCooldownUntil[route.accountIndex] ?? 0,
      this.modelCooldownUntil.get(this.routeKey(route)) ?? 0,
    );
  }

  private healthyFrom(start: number): number | undefined {
    for (let offset = 0; offset < this.routes.length; offset++) {
      const index = (start + offset) % this.routes.length;
      if (this.routeCoolingUntil(this.routes[index]) <= Date.now()) return index;
    }
    return undefined;
  }

  /** Pick the next route: honour an explicitly requested free model, keep the
   * current route sticky, and probe the preferred route again after the
   * recovery window. When every route is cooling, use the one that recovers
   * soonest instead of failing hard. */
  private selectRoute(requested?: string): number {
    if (!this.routes.length) {
      throw new LlmError(
        503,
        "没有可用的 OpenCode 免费模型；请配置 OPENCODE_API_KEY 或运行 opencode auth login。",
      );
    }

    const requestedIndex = this.routeIndexFor(requested);
    if (requestedIndex !== undefined && this.routeCoolingUntil(this.routes[requestedIndex]) <= Date.now()) {
      this.activeRoute = requestedIndex;
      return requestedIndex;
    }

    if (this.activeRoute !== 0) {
      const recovery = failoverRecoveryMs();
      if (recovery > 0 && Date.now() - this.switchedAt >= recovery) {
        this.activeRoute = 0;
      }
    }

    const healthy = this.healthyFrom(this.activeRoute);
    if (healthy !== undefined) {
      this.activeRoute = healthy;
      return healthy;
    }

    let soonest = this.activeRoute;
    let soonestAt = Infinity;
    this.routes.forEach((route, index) => {
      const until = this.routeCoolingUntil(route);
      if (until < soonestAt) {
        soonestAt = until;
        soonest = index;
      }
    });
    this.activeRoute = soonest;
    return soonest;
  }

  /** Move past a failed route. Returns the next route index, or undefined when
   * the error is not failover-worthy or every route has been tried. */
  private advanceRoute(failedIndex: number, error: unknown): number | undefined {
    const status = error instanceof LlmError ? error.status : 0;
    if (!FAILOVER_STATUSES.has(status)) return undefined;
    const route = this.routes[failedIndex];
    if (!route) return undefined;

    const now = Date.now();
    if (ACCOUNT_COOLDOWN_STATUSES.has(status)) {
      const until = now + (failoverRecoveryMs() || DEFAULT_FAILOVER_RECOVERY_MS);
      this.accountCooldownUntil[route.accountIndex] = Math.max(
        this.accountCooldownUntil[route.accountIndex] ?? 0,
        until,
      );
    } else {
      const until = now + modelCooldownMs();
      const key = this.routeKey(route);
      this.modelCooldownUntil.set(key, Math.max(this.modelCooldownUntil.get(key) ?? 0, until));
    }
    this.switchedAt = now;

    const next = this.healthyFrom((failedIndex + 1) % this.routes.length);
    if (next === undefined) return undefined;
    this.activeRoute = next;
    return next;
  }

  private requestBody(
    account: OpencodeAccountConfig,
    req: LlmChatRequest,
    stream: boolean,
    model: string,
  ) {
    // Each account serves its own model namespace: the primary's model ids are
    // meaningless to the fallback provider, so the caller-selected model is
    // resolved per account before the request is built.
    // The protocol uses camelCase; OpenAI-compatible gateways (NVIDIA NIM in
    // particular) reject unknown fields instead of ignoring them. Reasoning
    // effort is only sent to the OpenCode gateway that advertises it.
    const { maxTokens, messages, reasoningEffort, timeoutMs: _timeoutMs, ...rest } = req;
    const opencode = /opencode\.ai/i.test(account.baseUrl);
    return {
      ...rest,
      stream,
      model,
      messages: messages.map(toWireMessage),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...(reasoningEffort && opencode ? { reasoning_effort: reasoningEffort } : {}),
    };
  }

  private async post(
    account: OpencodeAccountConfig,
    pathname: string,
    body: unknown,
    timeoutOverrideMs?: number,
  ): Promise<Response> {
    const abort = new AbortController();
    const timeout = setTimeout(
      () => abort.abort(),
      timeoutOverrideMs && timeoutOverrideMs > 0 ? timeoutOverrideMs : timeoutMs(),
    );
    try {
      return await fetch(`${account.baseUrl}${pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${account.apiKey}`,
          // OpenCode Go gateway: identify the client and route by conversation.
          "User-Agent": process.env.OPENCODE_USER_AGENT || "OpenReel-Server/0.1",
          "x-opencode-session": process.env.OPENCODE_SESSION_ID || SESSION_ID,
          ...(process.env.OPENCODE_ORG_ID ? { "x-opencode-org-id": process.env.OPENCODE_ORG_ID } : {}),
        },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Stable per-process conversation ID so the gateway can cache/route prompts. */
const SESSION_ID = `sess-openreel-${crypto.randomUUID()}`;

export function toolsToOpenAi(tools: LlmToolDefinition[]): unknown[] {
  return tools.map((tool) => ({ type: "function", function: tool.function }));
}

/** Map the shared protocol's camelCase message shape onto the OpenAI wire
 * format. Gateways that validate strictly (NVIDIA NIM) reject unknown fields,
 * so assistant tool calls must be `tool_calls` and tool replies must carry
 * `tool_call_id`; image parts nest their URL as `image_url: { url }`. */
export function toWireMessage(message: LlmChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: message.role,
    content: toWireContent(message.content),
  };
  if (message.toolCalls?.length) out.tool_calls = message.toolCalls;
  if (message.toolCallId) out.tool_call_id = message.toolCallId;
  if (message.name) out.name = message.name;
  return out;
}

function toWireContent(content: LlmChatMessage["content"]): unknown {
  if (typeof content === "string") return content;
  return content.map((part) =>
    part.type === "image_url" ? { type: "image_url", image_url: { url: part.imageUrl } } : part,
  );
}
