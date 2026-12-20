/**
 * Lightweight Zustand store for TTS audio state that persists across
 * component mount/unmount cycles (e.g. switching inspector tabs).
 *
 * Only holds the generated audio blob and its "saved" status so the
 * user doesn't lose unsaved audio when navigating away from the TTS panel.
 * The durable copy lives on the server (tts_script_drafts audio columns);
 * this store is rehydrated from it after a page refresh.
 */
import { create } from "zustand";

interface TtsAudioState {
  /** The most recently generated audio blob, or null. */
  generatedAudio: Blob | null;
  /** Whether the current audio has been saved/downloaded. */
  isAudioSaved: boolean;
  /** Object URL for the current audio blob (for <audio> playback). */
  audioUrl: string | null;
  /** Server uploads-table id when the audio came from the TTS backend. */
  uploadId: string | null;
  /** Project the held audio belongs to, so a project switch can reset it. */
  projectId: string | null;

  setGeneratedAudio: (blob: Blob | null, uploadId?: string | null, projectId?: string | null) => void;
  markAudioSaved: () => void;
  clearAudio: () => void;
}

export const useTtsAudioStore = create<TtsAudioState>((set, get) => ({
  generatedAudio: null,
  isAudioSaved: false,
  audioUrl: null,
  uploadId: null,
  projectId: null,

  setGeneratedAudio: (blob, uploadId, projectId) => {
    const prev = get().audioUrl;
    if (prev) URL.revokeObjectURL(prev);

    if (!blob) {
      set({ generatedAudio: null, isAudioSaved: false, audioUrl: null, uploadId: null, projectId: null });
      return;
    }

    const url = URL.createObjectURL(blob);
    set({
      generatedAudio: blob,
      isAudioSaved: false,
      audioUrl: url,
      uploadId: uploadId ?? null,
      projectId: projectId ?? null,
    });
  },

  markAudioSaved: () => set({ isAudioSaved: true }),

  clearAudio: () => {
    const prev = get().audioUrl;
    if (prev) URL.revokeObjectURL(prev);
    set({ generatedAudio: null, isAudioSaved: false, audioUrl: null, uploadId: null, projectId: null });
  },
}));
