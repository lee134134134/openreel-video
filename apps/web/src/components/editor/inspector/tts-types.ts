import type { NarrationCue } from "../../../services/server-ai/tts";

/** Audio plus the server uploads-table row that can be deleted if discarded. */
export interface TtsAudioFile {
  blob: Blob;
  uploadId?: string;
  durationSec?: number;
  warnings?: string[];
  cues?: NarrationCue[];
}

export interface ElevenLabsModel {
  model_id: string;
  name: string;
  description?: string;
  can_do_text_to_speech?: boolean;
  languages?: Array<{ language_id: string; name: string }>;
}

export interface Voice {
  id: string;
  name: string;
  gender: "male" | "female";
  language: string;
}

export interface ElevenLabsVoice {
  voice_id: string;
  name: string;
  category: string;
  labels: Record<string, string>;
  preview_url?: string;
  /** Local voice reference-audio status (configured / missing / voices-dir...). */
  configured?: boolean;
  reference?: string;
  referencePath?: string;
  emotion?: string;
  adapterId?: string;
}
