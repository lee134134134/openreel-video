import type { PluginContext, TtsAdapter, TtsClipResult, TtsSynthesisOptions } from "@openreel/plugin-sdk";
import type { TtsRegistry } from "../registry/registry.module";

export const builtinTtsContext = {} as PluginContext;

export const DEFAULT_TTS_ADAPTER_ID = "indextts2";
const COSYVOICE_TTS_ADAPTER_ID = "cosyvoice";
const FALLBACK_TTS_ADAPTER_ID = "mock";

export function selectPreferredTts(adapters: readonly TtsAdapter[]): TtsAdapter {
  // Explicit choice via env; else prefer indexTTS2 (local, stable on this machine), then cosyvoice, then mock.
  const wanted = String(process.env.TTS_PROVIDER ?? "").trim().toLowerCase();
  if (wanted) {
    const hit = adapters.find((adapter) => adapter.id.toLowerCase() === wanted);
    if (hit) return hit;
  }
  const preferred = adapters.find((adapter) => adapter.id === DEFAULT_TTS_ADAPTER_ID);
  if (preferred) return preferred;
  const cosy = adapters.find((adapter) => adapter.id === COSYVOICE_TTS_ADAPTER_ID);
  if (cosy) return cosy;
  const fallback = adapters.find((adapter) => adapter.id === FALLBACK_TTS_ADAPTER_ID);
  return fallback ?? adapters[0];
}

export function resolveTts(registry: TtsRegistry, adapterId?: string): TtsAdapter {
  if (adapterId) {
    const adapter = registry.list().find((item) => item.id === adapterId);
    if (!adapter) throw new Error(`未找到配音适配器: ${adapterId}`);
    return adapter;
  }
  const adapters = registry.list();
  if (adapters.length === 0) throw new Error("未注册任何配音适配器");
  return selectPreferredTts(adapters);
}

export function synthesizeDefault(
  registry: TtsRegistry,
  text: string,
  options: TtsSynthesisOptions,
  out: { dir: string; basename: string },
): Promise<TtsClipResult> {
  return resolveTts(registry).synthesize(text, options, out, builtinTtsContext);
}
