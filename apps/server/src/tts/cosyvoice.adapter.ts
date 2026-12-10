import type { PluginContext, TtsAdapter, TtsClipResult, TtsSynthesisOptions, TtsVoice } from "@openreel/plugin-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import { probeAudioDuration, run } from "../render/ffmpeg.utils";

interface CosyVoiceConfig {
  baseUrl: string;
  timeoutMs: number;
}

function readConfig(): CosyVoiceConfig | null {
  const baseUrl = String(process.env.COSYVOICE_URL ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) return null;
  const timeoutMs = Math.max(10_000, Number(process.env.COSYVOICE_TIMEOUT_MS ?? 300_000) || 300_000);
  return { baseUrl, timeoutMs };
}

async function postJson<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`CosyVoice ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  return (await res.json()) as T;
}

export class CosyVoiceAdapter implements TtsAdapter {
  readonly id = "cosyvoice";
  readonly label = "CosyVoice（本地/可选，兼容 OpenAI 风格 TTS）";

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    const cfg = readConfig();
    if (!cfg) return [];
    return [{ id: "default", label: "CosyVoice default" }];
  }

  async synthesize(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    _ctx: PluginContext,
  ): Promise<TtsClipResult> {
    const cfg = readConfig();
    if (!cfg) throw new Error("未配置 COSYVOICE_URL");
    const payload = {
      model: process.env.COSYVOICE_MODEL || "cosyvoice",
      input: text,
      voice: options.voiceId || "default",
      speed: options.speed ?? 1,
      response_format: "wav",
    };
    // Try OpenAI-compatible /v1/audio/speech first, then /tts.
    let audio: Buffer | null = null;
    for (const endpoint of ["/v1/audio/speech", "/audio/speech", "/tts"]) {
      try {
        const res = await fetch(`${cfg.baseUrl}${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (!res.ok) continue;
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("application/json")) {
          const json = (await res.json()) as { url?: string; audio_url?: string };
          const url = json.url || json.audio_url;
          if (url) {
            const a = await fetch(url.startsWith("http") ? url : `${cfg.baseUrl}${url}`, { signal: AbortSignal.timeout(cfg.timeoutMs) });
            if (a.ok) { audio = Buffer.from(await a.arrayBuffer()); break; }
          }
        } else {
          audio = Buffer.from(await res.arrayBuffer());
          break;
        }
      } catch { /* try next */ }
    }
    if (!audio || audio.byteLength < 100) throw new Error("CosyVoice 未返回音频（请确认服务与接口）");
    fs.mkdirSync(out.dir, { recursive: true });
    const raw = path.join(out.dir, `${out.basename}.cosyvoice.raw`);
    const wav = path.join(out.dir, `${out.basename}.cosyvoice.wav`);
    fs.writeFileSync(raw, audio);
    // Normalize to wav for ffmpeg pipeline.
    const rr = await run(["-y", "-i", raw, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", wav], { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 120 });
    if (rr.code !== 0 || !fs.existsSync(wav)) {
      // maybe already wav
      fs.copyFileSync(raw, wav);
    }
    try { fs.rmSync(raw, { force: true }); } catch {}
    const durationSec = await probeAudioDuration(wav).catch(() => 0);
    return { audioPath: wav, durationSec, voiceId: options.voiceId || "default", text };
  }
}
