import { apiRequest } from "./api";

export interface SpeakInput {
  text?: string;
  markdown?: string;
  voiceId?: string;
  emotion?: string;
  speed?: number;
  bgmMood?: "calm" | "uplifting" | "cinematic" | "none";
  bgmVolume?: number;
  format?: "wav" | "mp3";
}

export interface SpeakResult {
  audioPath: string;
  url: string;
  durationSec: number;
  voiceId: string;
  text: string;
  chars: number;
}

export async function speakText(input: SpeakInput): Promise<SpeakResult> {
  return apiRequest<SpeakResult>("/tts/speak", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface OralizeInput {
  /** Source Markdown/plain-text document. */
  markdown: string;
  /** Minimum spoken length; the server defaults to 15k. */
  minChars?: number;
  /** Tone guidance, e.g. "轻松科普" / "第一人称测评". */
  style?: string;
  /** Parallel LLM requests (1-6). */
  concurrency?: number;
}

export interface OralizeResult {
  script: string;
  chars: number;
  minChars: number;
  meetsMinimum: boolean;
  sections: number;
  expansionPasses: number;
  /** Sections the LLM could not rewrite; the source text was used instead. */
  fallbackSections?: number;
  warning?: string;
}

/** Rewrite a document into a spoken script with the server-side LLM pool. */
export async function oralizeMarkdown(input: OralizeInput): Promise<OralizeResult> {
  return apiRequest<OralizeResult>("/tts/script", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
