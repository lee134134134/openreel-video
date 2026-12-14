import * as fs from "node:fs";
import * as path from "node:path";
import type {
  PluginContext,
  TtsAdapter,
  TtsClipResult,
  TtsSynthesisOptions,
  TtsVoice,
} from "@openreel/plugin-sdk";
import { probeAudioDuration, run } from "../render/ffmpeg.utils";

/** Local ChatTTS voice service (services/chattts). */
export function chatTtsUrl(): string {
  return process.env.CHATTTS_URL || "http://127.0.0.1:8788";
}

export interface ChatTtsVoicePreset {
  id: string;
  seed: number;
}

/**
 * Seed presets: a ChatTTS speaker is sampled from a Gaussian with torch's
 * RNG, so a seed is a stable, shareable voice ("抽卡").
 * CHATTTS_VOICES="男声1=4444,女声1=2222".
 */
export function chatTtsVoices(): ChatTtsVoicePreset[] {
  const raw = process.env.CHATTTS_VOICES || "男声1=4444,女声1=2222";
  const out: ChatTtsVoicePreset[] = [];
  for (const entry of raw.split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const id = entry.slice(0, eq).trim();
    const seed = Number(entry.slice(eq + 1).trim());
    if (id && Number.isInteger(seed)) out.push({ id, seed });
  }
  return out;
}

function envNumber(name: string): number | undefined {
  const raw = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(raw) ? raw : undefined;
}

/**
 * ChatTTS adapter: seed-based gacha voices served by services/chattts.
 * One HTTP call per text chunk; the service serialises generation itself.
 */
export class ChatTtsAdapter implements TtsAdapter {
  readonly id = "chattts";
  readonly label = "ChatTTS 抽卡音色";

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    return chatTtsVoices().map((voice) => ({
      id: voice.id,
      label: voice.id,
      // The app proxies the cached sample through /api/tts/preview/:voiceId.
      previewUrl: `/api/tts/preview/${encodeURIComponent(voice.id)}`,
      meta: { seed: voice.seed },
    }));
  }

  async synthesize(
    text: string,
    options: TtsSynthesisOptions,
    out: { dir: string; basename: string },
    _ctx: PluginContext,
  ): Promise<TtsClipResult> {
    const body = {
      text,
      voiceId: options.voiceId,
      speed: options.speed,
      temperature: envNumber("CHATTTS_TEMPERATURE"),
      topP: envNumber("CHATTTS_TOP_P"),
      topK: envNumber("CHATTTS_TOP_K"),
    };
    let response: Response;
    try {
      response = await fetch(`${chatTtsUrl()}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(
        `ChatTTS 服务不可用（${chatTtsUrl()}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`ChatTTS 合成失败 (${response.status}): ${detail}`);
    }
    fs.mkdirSync(out.dir, { recursive: true });
    const wavPath = path.join(out.dir, `${out.basename}.wav`);
    fs.writeFileSync(wavPath, Buffer.from(await response.arrayBuffer()));
    let audioPath = wavPath;
    if (options.format === "mp3") {
      // Long-form jobs expect MP3 end to end, like the indexTTS2 pipeline.
      const mp3Path = path.join(out.dir, `${out.basename}.mp3`);
      const convert = await run(
        ["-y", "-hide_banner", "-i", wavPath, "-ar", "48000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "192k", mp3Path],
        { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 600 },
      );
      if (convert.code !== 0 || !fs.existsSync(mp3Path)) {
        throw new Error(`ChatTTS 音频转 MP3 失败: ${convert.stderr.slice(-300)}`);
      }
      fs.rmSync(wavPath, { force: true });
      audioPath = mp3Path;
    }
    return {
      audioPath,
      durationSec: await probeAudioDuration(audioPath),
      voiceId: options.voiceId,
      text,
    };
  }
}
