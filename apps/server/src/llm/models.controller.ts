import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Post,
  ServiceUnavailableException,
} from "@nestjs/common";
import { LlmError, OpencodeClient, type OpencodeAccountConfig } from "./opencode.client";
import { isFreeModel } from "./opencode-free-models";

interface ModelOption {
  id: string;
  label: string;
}

interface ServerConnection {
  /** Resolved OpenCode Go base URL (key stays on the server). */
  baseUrl: string;
  /** Free model the server selected automatically. */
  model: string;
  freeModel: string | null;
  /** Every free model the OpenCode Go account advertises, best first. */
  freeModels: string[];
  keyConfigured: boolean;
  fallback: { baseUrl: string; model: string; keyConfigured: boolean } | null;
}

const MODEL_CACHE_MS = 60_000;

function withoutProviderPrefix(value: string): string {
  const slash = value.indexOf("/");
  return slash >= 0 && slash < value.length - 1 ? value.slice(slash + 1) : value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function modelOptions(payload: unknown): ModelOption[] {
  const root = asRecord(payload);
  const entries = Array.isArray(payload) ? payload : root?.data;
  if (!Array.isArray(entries)) return [];

  const models: ModelOption[] = [];
  for (const entry of entries) {
    const model = asRecord(entry);
    if (!model || typeof model.id !== "string" || !model.id.trim()) continue;
    const id = withoutProviderPrefix(model.id.trim());
    const rawLabel = [model.label, model.name].find((value) => typeof value === "string" && value.trim());
    const label = withoutProviderPrefix(typeof rawLabel === "string" ? rawLabel.trim() : id);
    models.push({ id, label });
  }
  return models;
}

/** Available gateway models, cached briefly to protect the provider endpoint. */
@Controller("llm")
export class ModelsController {
  private cache?: { expiresAt: number; models: ModelOption[] };

  constructor(private readonly client: OpencodeClient) {}

  @Get("models")
  async models(): Promise<ModelOption[]> {
    if (this.cache && this.cache.expiresAt > Date.now()) return this.cache.models;

    const accounts = [this.client.config, this.client.fallback].filter(
      (config): config is OpencodeAccountConfig => Boolean(config),
    );
    const lists = await Promise.all(accounts.map((account) => this.fetchModels(account)));
    const merged = new Map<string, ModelOption>();
    for (const models of lists) {
      for (const model of models) merged.set(model.id, model);
    }
    const all = [...merged.values()].sort((left, right) => {
      const freeDifference = Number(isFreeModel(right.id)) - Number(isFreeModel(left.id));
      return freeDifference || left.label.localeCompare(right.label);
    });
    this.cache = { models: all, expiresAt: Date.now() + MODEL_CACHE_MS };
    return all;
  }

  /**
   * Auto-discovery for the AI 编辑器: report the free model the server
   * selected on OpenCode Go (and fallback) plus the account's free model ids,
   * so the browser can connect without asking the user for a key or endpoint.
   * Models are fetched fresh on each request to handle dynamic free‑model changes.
   */
  @Get("connection")
  async connection(): Promise<ServerConnection> {
    const primary = this.client.config;
    const fallback = this.client.fallback;
    // Fetch models from both accounts fresh each time.
    const primaryAdvertised = await this.fetchModels(primary);
    const primaryFreeModels = primaryAdvertised.map((m) => m.id).filter(isFreeModel);
    // Start with primary free models, then add any free models from fallback.
    let allFreeModels = [...primaryFreeModels];
    let fallbackFreeModels: string[] = [];
    if (fallback) {
      const fallbackAdvertised = await this.fetchModels(fallback);
      fallbackFreeModels = fallbackAdvertised.map((m) => m.id).filter(isFreeModel);
      // Add only those not already present.
      for (const m of fallbackFreeModels) {
        if (!allFreeModels.includes(m)) allFreeModels.push(m);
      }
    }
    // Pick the best free model: primary's explicit freeModel, then primary's first free, then fallback's first free.
    let freeModel: string | null = null;
    if (primary.freeModel && primaryFreeModels.includes(primary.freeModel)) {
      freeModel = primary.freeModel;
    } else if (primaryFreeModels.length > 0) {
      freeModel = primaryFreeModels[0];
    } else if (fallback && fallbackFreeModels.length > 0) {
      freeModel = fallbackFreeModels[0];
    }
    const freeModels = allFreeModels;
    return {
      baseUrl: primary.baseUrl,
      model: freeModel ?? primary.model,
      freeModel,
      freeModels,
      keyConfigured: Boolean(primary.apiKey) || (fallback && Boolean(fallback.apiKey)) ? true : false,
      fallback: fallback
        ? {
            baseUrl: fallback.baseUrl,
            model: fallback.model,
            keyConfigured: Boolean(fallback.apiKey),
          }
        : null,
    };
  }

  /** Server-side chat proxy for browser editing sessions. The model is
   * forced to a free OpenCode Go model; only the response crosses back. */
  @Post("chat")
  async chat(@Body() body: unknown): Promise<unknown> {
    if (!this.client.config.apiKey) {
      throw new ServiceUnavailableException("服务器未配置 OpenCode Go 密钥，无法自动连接免费模型。");
    }
    const messages = (body as { messages?: unknown })?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new BadRequestException("缺少 messages。");
    }
    try {
      return await this.client.chatRaw(body);
    } catch (error) {
      if (error instanceof LlmError) {
        const status = error.status >= 400 && error.status < 600 ? error.status : HttpStatus.BAD_GATEWAY;
        throw new HttpException(error.message, status);
      }
      throw error;
    }
  }

  /**
   * Semantic highlight ranking (Live Mixer-style): combines transcript context
   * with local audio candidates and asks the LLM to pick high-value clips.
   * Falls back to an empty list on LLM failure; the caller keeps local results.
   */
  @Post("highlights")
  async highlights(
    @Body()
    body: {
      transcript?: Array<{ start: number; end: number; text: string }>;
      candidates?: Array<{ start: number; end: number; score: number; reason?: string }>;
      preferences?: { targetClipCount?: number; minClipDuration?: number; maxClipDuration?: number; prompt?: string };
      durationSec?: number;
    },
  ): Promise<{ highlights: Array<{ start: number; end: number; score: number; title: string; reason: string }> }> {
    if (!this.client.config.apiKey) {
      throw new ServiceUnavailableException("服务器未配置 OpenCode Go 密钥，无法进行语义高光分析。");
    }
    const transcript = Array.isArray(body?.transcript) ? body.transcript.slice(0, 400) : [];
    const candidates = Array.isArray(body?.candidates) ? body.candidates.slice(0, 40) : [];
    const prefs = body?.preferences ?? {};
    const target = Math.max(1, Math.min(20, Number(prefs.targetClipCount) || 5));
    const minDur = Math.max(1, Number(prefs.minClipDuration) || 5);
    const maxDur = Math.max(minDur, Number(prefs.maxClipDuration) || 60);
    const durationSec = Number(body?.durationSec) || 0;
    const prompt = String(prefs.prompt ?? "").trim().slice(0, 400);

    const system = [
      "你是视频剪辑助手。根据转写文本和候选片段，挑选最值得保留的高光片段。",
      "只输出严格 JSON：{\"highlights\":[{\"start\":秒,\"end\":秒,\"score\":1-10,\"title\":\"短标题\",\"reason\":\"简短原因\"}]}",
      `返回 ${target} 个以内片段，每个片段 ${minDur}-${maxDur} 秒，不重叠，按时间排序。`,
      "score 综合信息密度、情绪/卖点/金句、完整性；reason 要具体，不要泛泛。",
      prompt ? `用户额外要求：${prompt}` : "",
    ].filter(Boolean).join("\n");

    const user = JSON.stringify({
      durationSec,
      transcript: transcript.map((s) => ({ start: +Number(s.start).toFixed(2), end: +Number(s.end).toFixed(2), text: String(s.text ?? "").slice(0, 200) })),
      candidates: candidates.map((c) => ({ start: +Number(c.start).toFixed(2), end: +Number(c.end).toFixed(2), score: +Number(c.score).toFixed(2), reason: String(c.reason ?? "").slice(0, 80) })),
    });

    try {
      const raw = await this.client.chatRaw({
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.2,
        max_tokens: 1200,
      });
      const content = this.extractChatContent(raw);
      const parsed = this.extractJson(content);
      const highlights = this.normalizeHighlights(parsed, durationSec, minDur, maxDur, target);
      return { highlights };
    } catch (error) {
      if (error instanceof LlmError) {
        const status = error.status >= 400 && error.status < 600 ? error.status : HttpStatus.BAD_GATEWAY;
        throw new HttpException(error.message, status);
      }
      throw error;
    }
  }

  private extractChatContent(raw: unknown): string {
    const root = asRecord(raw);
    const choices = Array.isArray(root?.choices) ? root.choices : [];
    const message = asRecord(asRecord(choices[0])?.message);
    const content = message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((part) => (asRecord(part)?.type === "text" ? String(asRecord(part)?.text ?? "") : "")).join("");
    }
    return "";
  }

  private extractJson(content: string): unknown {
    const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
    const candidate = fenced ?? content.match(/\{[\s\S]*\}/)?.[0];
    if (!candidate) throw new Error("LLM 未返回有效 JSON");
    return JSON.parse(candidate) as unknown;
  }

  private normalizeHighlights(
    parsed: unknown,
    durationSec: number,
    minDur: number,
    maxDur: number,
    target: number,
  ): Array<{ start: number; end: number; score: number; title: string; reason: string }> {
    const root = asRecord(parsed);
    const items = Array.isArray(parsed) ? parsed : Array.isArray(root?.highlights) ? root.highlights : [];
    const out: Array<{ start: number; end: number; score: number; title: string; reason: string }> = [];
    for (const item of items) {
      const row = asRecord(item);
      if (!row) continue;
      let start = Math.max(0, Number(row.start) || 0);
      let end = Math.max(start, Number(row.end) || 0);
      if (end - start < minDur) end = start + minDur;
      if (end - start > maxDur) end = start + maxDur;
      if (durationSec > 0) {
        end = Math.min(end, durationSec);
        start = Math.max(0, Math.min(start, end - minDur));
        if (end - start < 1) continue;
      }
      const score = Math.max(1, Math.min(10, Number(row.score) || 5));
      const title = String(row.title ?? "高光片段").trim().slice(0, 40) || "高光片段";
      const reason = String(row.reason ?? "语义高光").trim().slice(0, 120) || "语义高光";
      const overlaps = out.some((h) => start < h.end && end > h.start);
      if (overlaps) continue;
      out.push({ start: +start.toFixed(2), end: +end.toFixed(2), score: +score.toFixed(2), title, reason });
      if (out.length >= target) break;
    }
    return out.sort((a, b) => a.start - b.start);
  }

  private async fetchModels(account: OpencodeAccountConfig): Promise<ModelOption[]> {
    try {
      const response = await fetch(`${account.baseUrl.replace(/\/$/, "")}/models`, {
        headers: { Authorization: `Bearer ${account.apiKey}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) return [];
      return modelOptions((await response.json()) as unknown);
    } catch {
      return [];
    }
  }
}
