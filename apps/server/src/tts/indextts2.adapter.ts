import * as fs from "node:fs";
import * as path from "node:path";
import type { PluginContext, TtsAdapter, TtsClipResult, TtsSynthesisOptions, TtsVoice } from "@openreel/plugin-sdk";
import { probeAudioDuration, run } from "../render/ffmpeg.utils";

export function indexTts2Url(): string {
  return process.env.INDEXTTS2_URL || "http://127.0.0.1:8787";
}

export function indexTts2Available(): boolean {
  if (process.env.INDEXTTS2_URL) return true;
  const candidates = [
    path.resolve(process.cwd(), "services/indextts2"),
    path.resolve(process.cwd(), "../services/indextts2"),
    path.resolve(process.cwd(), "../../services/indextts2"),
    path.resolve(process.cwd(), "../../../services/indextts2"),
  ];
  return candidates.some((dir) => fs.existsSync(path.join(dir, ".ready")));
}

/**
 * indexTTS2 local open-source TTS adapter.
 * Expects a local HTTP service compatible with a simple JSON POST /tts contract:
 * { text, voiceId?, speed?, emotion?, styleDegree?, promptWav? } -> audio/wav.
 * This keeps the integration local-first and low-risk; when service is unavailable,
 * adapter selection falls back to other configured local/cloud adapters.
 */
function splitLongSentences(input: string): string {
  const normalized = input.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const parts = normalized
    .split(/([。！？!?；;])/)
    .reduce<string[]>((acc, cur) => {
      if (!cur) return acc;
      if (/^[。！？!?；;]$/.test(cur)) {
        acc[acc.length - 1] = (acc[acc.length - 1] ?? "") + cur;
      } else {
        acc.push(cur.trim());
      }
      return acc;
    }, [])
    .flatMap((s) => {
      const t = s.trim();
      if (t.length <= 26) return [t];
      // split long clauses for spoken rhythm
      return t.split(/([，,、])/).reduce<string[]>((acc, cur) => {
        if (!cur) return acc;
        if (/^[，,、]$/.test(cur)) {
          acc[acc.length - 1] = (acc[acc.length - 1] ?? "") + cur;
        } else {
          acc.push(cur.trim());
        }
        return acc;
      }, []).filter(Boolean);
    })
    .filter(Boolean);
  return parts.join("\n");
}

function clampStyleDegree(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.55;
  return Math.max(0.5, Math.min(0.6, value));
}

export class IndexTts2Adapter implements TtsAdapter {
  readonly id = "indextts2";
  readonly label = "indexTTS2 本地配音";

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    const configured = (process.env.INDEXTTS2_VOICES || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (configured.length > 0) {
      return configured.map((id) => ({ id, label: id }));
    }
    return [{ id: "default", label: "默认音色（口语化自然）" }];
  }

  async synthesize(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    _ctx: PluginContext,
  ): Promise<TtsClipResult> {
    fs.mkdirSync(out.dir, { recursive: true });
    const rawPath = path.join(out.dir, `${out.basename}.raw.wav`);
    const wavPath = path.join(out.dir, `${out.basename}.wav`);
    const spoken = splitLongSentences(text);
    const payload = {
      text: spoken,
      voiceId: options.voiceId || "default",
      speed: options.speed ?? 0.95,
      // 口语化、松弛自然、轻微日常对话感、语气平实不夸张
      emotion: options.emotion ?? "neutral",
      styleDegree: clampStyleDegree(options.styleDegree),
      promptWav: process.env.INDEXTTS2_PROMPT_WAV,
      style: "口语化、松弛自然、带轻微日常对话感、语气平实不夸张",
    };

    let res: Response;
    try {
      res = await fetch(`${indexTts2Url()}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (err) {
      const detail = String((err as Error)?.message ?? err);
      throw new Error(
        `indexTTS2 服务不可达（${indexTts2Url()}），请先启动本地 indexTTS2 服务: ${detail.slice(0, 200)}`,
      );
    }
    if (!res.ok) throw new Error(`indexTTS2 合成失败 (${res.status}): ${(await res.text()).slice(0, 400)}`);

    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(rawPath, buffer);

    const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
    const convert = await run(
      ["-y", "-i", rawPath, "-ac", "1", "-ar", "48000", wavPath],
      { command: ffmpegPath, timeoutSec: 60 },
    );
    fs.rmSync(rawPath, { force: true });
    if (convert.code !== 0 || !fs.existsSync(wavPath)) {
      throw new Error(`indexTTS2 语音转码失败: ${convert.stderr.slice(-300)}`);
    }
    const durationSec = await probeAudioDuration(wavPath).catch(() => 1.5);
    return { audioPath: wavPath, durationSec, voiceId: options.voiceId || "default", text };
  }
}
