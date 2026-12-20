import type { OpencodeAccountConfig, OpencodeClientConfig } from "./opencode.client";
import { storedOpencodeKey } from "./opencode-auth";

/**
 * Auto-connect the two opencode2 accounts used by the OpenCode CLI:
 *  - OpenCode Go  (https://opencode.ai/inference/go/openai/v1)
 *  - personal/opencode (https://opencode.ai/inference/openai/v1)
 *
 * Both accounts expose free models whose ids end in `-free`. We probe their
 * `/models` endpoints at startup and keep *every* free model each account
 * advertises, so the client can rotate through the whole pool when a model is
 * rate-limited or an account (e.g. Go without an active subscription) returns
 * 403 permission errors.
 */
export const OPENCODE_GO_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_PERSONAL_URL = "https://opencode.ai/inference/openai/v1";

/** Preferred free models, most capable first. Unknown free ids still work.
 *  Policy: subq (max variant first) → iceman as the automatic fallback. */
const FREE_MODEL_PREFERENCE = [
  // Long-context reasoning + tool calling: best for MD scripts and the agent loop.
  "subq-savant-1.4-free",
  // Fallback when subq is cooling or unavailable.
  "iceman-contributor-free",
  "iceman-free",
  "hy4-flash-free",
  "deepseek-v4.1-flash-free",
  "mimo-v2.6-flash-free",
  "longcat-2.5-free",
  "beam-free",
  "nemotron-3.5-lightning-free",
  "glm-5.3-flash-free",
  "qwen3.8-flash-free",
  "kimi-k3-free",
];

/** Within one preferred family, the `max` variant wins over savant/regular. */
function variantRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower.includes("max")) return 0;
  if (lower.includes("savant")) return 1;
  return 2;
}

function staticRank(id: string): number {
  const index = FREE_MODEL_PREFERENCE.indexOf(id);
  return index === -1 ? FREE_MODEL_PREFERENCE.length : index;
}

/**
 * Model-name fragments the workspace should try first, in order. Defaults to
 * the two headline free models (subq, iceman); override with
 * OPENCODE_PREFERRED_MODELS="subq,iceman,hy4". Every matching free model is
 * kept in the pool, so switching happens automatically when one is cooling.
 */
export function preferredModelPatterns(): string[] {
  return String(process.env.OPENCODE_PREFERRED_MODELS ?? "subq,iceman")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

/** Region/provider blocklist, e.g. OPENCODE_EXCLUDE_MODELS="muse-ember,muse-spark". */
export function excludedModelPatterns(): string[] {
  return String(process.env.OPENCODE_EXCLUDE_MODELS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

export function isExcludedModel(id: string): boolean {
  const lower = id.toLowerCase();
  return excludedModelPatterns().some((pattern) => lower === pattern || lower.startsWith(pattern));
}

interface ProbedAccount extends OpencodeAccountConfig {
  freeModels: string[];
  /** Every model id the account advertises (paid + free). */
  models: string[];
}

export function isFreeModel(id: string): boolean {
  return /(^|-)free($|-)/.test(id);
}

/** All free ids, de-duplicated and ordered: OPENCODE_PREFERRED_MODELS first
 * (subq, iceman by default; max variants first inside a family), then the
 * static capability preference. */
export function orderFreeModels(ids: readonly string[]): string[] {
  const free = [...new Set(ids.filter((id) => isFreeModel(id) && !isExcludedModel(id)))];
  const ranked: string[] = [];
  for (const pattern of preferredModelPatterns()) {
    const matches = free
      .filter((model) => model.toLowerCase().includes(pattern) && !ranked.includes(model))
      .sort((a, b) => variantRank(a) - variantRank(b) || staticRank(a) - staticRank(b));
    ranked.push(...matches);
  }
  const preferred = FREE_MODEL_PREFERENCE.filter((model) => free.includes(model) && !ranked.includes(model));
  const rest = free.filter((model) => !ranked.includes(model) && !FREE_MODEL_PREFERENCE.includes(model));
  return [...ranked, ...preferred, ...rest];
}

export function pickFreeModel(ids: readonly string[], preferred?: string): string | undefined {
  const free = orderFreeModels(ids);
  if (!free.length) return undefined;
  if (preferred && free.includes(preferred)) return preferred;
  return free[0];
}

/** Honour an explicitly configured model when the account advertises it —
 * including paid models such as `hy4`. Otherwise fall back to a free model. */
export function pickModel(ids: readonly string[], preferred?: string): string | undefined {
  if (preferred && ids.includes(preferred)) return preferred;
  return pickFreeModel(ids, preferred);
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

async function probeAccount(
  baseUrl: string,
  keys: readonly string[],
  preferredModel?: string,
): Promise<ProbedAccount | null> {
  const url = baseUrl.replace(/\/$/, "");
  for (const apiKey of keys) {
    try {
      const response = await fetch(`${url}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) continue;
      const payload = (await response.json()) as { data?: Array<{ id?: string }> } | Array<{ id?: string }>;
      const ids = (Array.isArray(payload) ? payload : payload.data ?? [])
        .map((model) => model.id)
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
      // Always prefer a free model, even when a paid one was configured:
      // OpenCode Go exposes free siblings (hy4 → hy4-flash-free) and the
      // product must spend zero quota whenever one is available.
      const freeModels = orderFreeModels(ids);
      const model = pickFreeModel(ids, preferredModel) ?? pickModel(ids, preferredModel);
      if (model) {
        return { baseUrl: url, apiKey, model, freeModel: freeModels[0], freeModels, models: ids };
      }
    } catch {
      // Try the next key / account; startup must never fail because of a probe.
    }
  }
  return null;
}

/** Resolution result: primary account, optional fallback, and the merged free
 * model pool the client rotates through on quota/permission failures. */
export interface ResolvedOpencodeAccounts {
  primary: OpencodeAccountConfig;
  fallback: OpencodeAccountConfig | undefined;
  /** Additional configured OpenAI-compatible accounts, tried in order after
   * both OpenCode accounts fail (e.g. NVIDIA NIM). */
  fallbacks: OpencodeAccountConfig[];
  freeModels: string[];
}

function toAccount(
  probe: ProbedAccount | null,
  fallbackUrl: string,
  fallbackKey: string,
  preferredModel?: string,
): OpencodeAccountConfig {
  if (!probe) {
    // Discovery failed (offline / gateway error): keep one configured model so
    // a transient probe failure does not disable the LLM entirely.
    const model = preferredModel && isFreeModel(preferredModel)
      ? preferredModel
      : fallbackKey
        ? preferredModel || ""
        : "";
    return { baseUrl: fallbackUrl, apiKey: fallbackKey, model, freeModels: undefined };
  }
  const freeModel = pickFreeModel(probe.freeModels) ?? (isFreeModel(probe.model) ? probe.model : undefined);
  return {
    baseUrl: probe.baseUrl,
    apiKey: probe.apiKey,
    model: freeModel ?? probe.model,
    freeModel,
    freeModels: probe.freeModels,
  };
}

/** Resolve both accounts and every free model they advertise. */
export async function resolveOpencodeAccounts(config: OpencodeClientConfig): Promise<ResolvedOpencodeAccounts> {
  const storedKey = storedOpencodeKey();
  const goUrl = config.baseUrl.includes("/inference/go/") ? config.baseUrl : OPENCODE_GO_URL;
  const personalUrl = OPENCODE_PERSONAL_URL;
  const fallbackUrl = String(config.fallback?.baseUrl ?? "").replace(/\/$/, "");
  const isOpenCodeFallback = /opencode\.ai/i.test(fallbackUrl);

  // The OpenCode Go key usually lives in the env; the personal key may come
  // from the CLI auth store or the fallback env slot. Try in that order,
  // falling back to whichever key actually authenticates each endpoint.
  const goKeys = unique([config.apiKey, storedKey, isOpenCodeFallback ? config.fallback?.apiKey : undefined]);
  const personalKeys = unique([storedKey, config.apiKey, isOpenCodeFallback ? config.fallback?.apiKey : undefined]);

  const [go, personal] = await Promise.all([
    probeAccount(goUrl, goKeys, config.model),
    probeAccount(personalUrl, personalKeys, config.fallback?.model),
  ]);

  const goAccount = toAccount(go, goUrl, config.apiKey || storedKey || "", config.model);
  const personalAccount = toAccount(
    personal,
    personalUrl,
    storedKey || config.fallback?.apiKey || "",
    config.fallback?.model,
  );

  // Prefer Go when it advertises models, otherwise start on the personal
  // account so a Go key without an active subscription never blocks startup.
  let primary: OpencodeAccountConfig;
  let fallback: OpencodeAccountConfig | undefined;
  if (go) {
    primary = goAccount;
    // Keep the personal key as a fallback even if its /models probe failed
    // transiently; the chat endpoint may still work with the configured model.
    fallback = personalAccount.apiKey ? personalAccount : undefined;
  } else if (personal) {
    primary = personalAccount;
    fallback = goKeys.length ? goAccount : undefined;
  } else {
    primary = goAccount;
    fallback = config.fallback?.apiKey ? personalAccount : undefined;
  }

  const freeModels = unique([
    ...(primary.freeModels ?? []),
    ...(fallback?.freeModels ?? []),
  ]);

  // A configured non-OpenCode fallback (NVIDIA NIM, vLLM, etc.) is kept as an
  // extra account. It is tried only after both OpenCode accounts are cooled,
  // so free OpenCode models remain first choice but a dead Go subscription no
  // longer stops the whole pipeline.
  const fallbacks: OpencodeAccountConfig[] = [];
  if (!isOpenCodeFallback && config.fallback?.apiKey && fallbackUrl) {
    const probe = await probeAccount(fallbackUrl, [String(config.fallback.apiKey)], config.fallback.model);
    const model = String(config.fallback.model ?? "").trim();
    if (model) {
      fallbacks.push({
        baseUrl: probe?.baseUrl || fallbackUrl,
        apiKey: String(config.fallback.apiKey),
        model: probe?.model || model,
        freeModels: probe?.freeModels,
      });
    }
  }

  console.log(
    `[opencode] accounts: primary=${primary.model}` +
      (primary.freeModels ? ` (${primary.freeModels.length} free)` : "") +
      ` · ${primary.baseUrl.includes("/go/") ? "go" : "personal"}` +
      (fallback ? ` · fallback=${fallback.model} (${fallback.freeModels?.length ?? 0} free)` : " · fallback=none") +
      (fallbacks.length ? ` · extra=${fallbacks.map((account) => `${account.model}@${account.baseUrl}`).join(",")}` : "") +
      ` · pool=${freeModels.length}`,
  );

  return { primary, fallback, fallbacks, freeModels };
}
