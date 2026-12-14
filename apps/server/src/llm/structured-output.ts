import type { LlmChatMessage } from "@openreel/plugin-sdk";
import type { OpencodeClient } from "./opencode.client";

/**
 * One structured-JSON round-trip with a repair retry.
 *
 * Free models occasionally return prose, a truncated object or a stray comma.
 * Instead of immediately falling back to a template, the invalid answer is
 * sent back with the validation error and the model gets one chance to fix it.
 * Every caller still supplies its own validator (the schema is domain
 * specific) and may supply a deterministic fallback of last resort.
 */
export interface StructuredJsonRequest<T> {
  messages: LlmChatMessage[];
  /** Turn the parsed JSON into a typed value or throw with a useful message. */
  validate: (raw: unknown) => T;
  /** Custom extraction (e.g. a domain-specific salvage path) before validate. */
  extract?: (content: string) => unknown;
  /** Deterministic value when every attempt failed. Omit to throw instead. */
  fallback?: () => T | Promise<T>;
  maxTokens?: number;
  /** Empty/omitted = the client's auto-discovered free model. */
  model?: string;
  /** Repair retries after the first attempt. Default 1. */
  repairs?: number;
  reasoningEffort?: "none" | "low" | "high";
  /** Short name used in log/repair messages, e.g. "视频计划". */
  label?: string;
  onRepair?: (error: string, attempt: number) => void;
}

export interface StructuredJsonResult<T> {
  value: T;
  /** Parsed JSON of the successful attempt (before validation). */
  raw: unknown;
  attempts: number;
  repaired: boolean;
  fallbackUsed: boolean;
}

/** Fenced block, then the first JSON object, then the whole string. */
export function extractJsonCandidate(content: string): unknown {
  const text = String(content ?? "").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidates = [fenced, text.match(/\{[\s\S]*\}/)?.[0], text].filter(
    (candidate): candidate is string => Boolean(candidate && candidate.trim()),
  );
  let lastError: Error | undefined;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error as Error;
    }
  }
  throw new Error(`LLM 响应中没有可解析的 JSON: ${String(lastError?.message ?? "empty")}`);
}

export async function completeStructuredJson<T>(
  client: Pick<OpencodeClient, "complete">,
  request: StructuredJsonRequest<T>,
): Promise<StructuredJsonResult<T>> {
  const repairs = Math.max(0, Math.floor(request.repairs ?? 1));
  const label = request.label ?? "结构化输出";
  const messages: LlmChatMessage[] = [...request.messages];
  let lastError = "";

  for (let attempt = 0; attempt <= repairs; attempt += 1) {
    const result = await client.complete({
      model: request.model ?? "",
      maxTokens: request.maxTokens ?? 4000,
      reasoningEffort: request.reasoningEffort ?? "low",
      messages,
    });
    try {
      const raw = request.extract ? request.extract(result.content) : extractJsonCandidate(result.content);
      const value = request.validate(raw);
      return { value, raw, attempts: attempt + 1, repaired: attempt > 0, fallbackUsed: false };
    } catch (error) {
      lastError = String((error as Error)?.message ?? error).slice(0, 800);
      request.onRepair?.(lastError, attempt + 1);
      if (attempt >= repairs) break;
      // Keep the invalid answer in context, then state exactly what was wrong.
      messages.push({ role: "assistant", content: String(result.content ?? "").slice(0, 6000) });
      messages.push({
        role: "user",
        content: `${label}的上一次输出不可用：${lastError}。请修正后只输出严格 JSON（不要 Markdown、不要解释、不要省略字段）。`,
      });
    }
  }

  if (request.fallback) {
    return { value: await request.fallback(), raw: undefined, attempts: repairs + 1, repaired: repairs > 0, fallbackUsed: true };
  }
  throw new Error(`${label}失败（已修复重试 ${repairs} 次）：${lastError}`);
}
