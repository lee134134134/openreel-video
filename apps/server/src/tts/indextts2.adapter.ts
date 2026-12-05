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
export class IndexTts2Adapter implements TtsAdapter {
  readonly id = "indextts2";
  readonly label = "indexTTS2 本地开源配音";

  async voices(_ctx: PluginContext): Promise<TtsVoice[]> {
    const configured = (process.env.INDEXTTS2_VOICES || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (configured.length > 0) {
      return configured.map((id) => ({ id, label: id }));
    }
    return [{ id: "default", label: "默认音色" }];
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
    const payload = {
      text,
      voiceId: options.voiceId || "default",
      speed: options.speed ?? 1,
      emotion: options.emotion,
      styleDegree: options.styleDegree,
      promptWav: process.env.INDEXTTS2_PROMPT_WAV,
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
