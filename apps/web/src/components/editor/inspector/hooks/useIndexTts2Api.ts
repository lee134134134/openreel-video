import { useCallback, useEffect, useState } from "react";
import { apiRequest, resolveServerUrl, ServerApiError } from "../../../../services/server-ai/api";
import { useProjectStore } from "../../../../stores/project-store";
import type { TtsAudioFile } from "../tts-types";

export interface IndexTts2Voice {
  id: string;
  label: string;
  /** Which TTS adapter owns this voice (chattts / indextts2). */
  adapterId?: string;
  /** Optional audition URL served by the API server. */
  previewUrl?: string;
}

interface TtsVoiceGroup {
  adapterId?: string;
  adapterLabel?: string;
  voices?: Array<{ id?: string; label?: string; previewUrl?: string }>;
}

export interface TtsJobView {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  chars?: number;
  elapsedSec?: number;
  durationSec?: number;
  url?: string;
  uploadId?: string;
  error?: string;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Local indexTTS2 voice list + synthesis.
 *
 * The project standard is the local indexTTS2 service (apps/server proxies it
 * at /api/tts): voices come from the adapter and synthesized WAVs are served
 * back under /api/files/uploads.
 */
export function useIndexTts2Api(): {
  available: boolean;
  voices: IndexTts2Voice[];
  isLoading: boolean;
  generate: (text: string, voiceId?: string, speed?: number) => Promise<TtsAudioFile>;
  /** Long-form path: background job + polling, then the finished audio. */
  generateLong: (text: string, voiceId?: string, speed?: number, signal?: AbortSignal) => Promise<TtsAudioFile>;
} {
  const [voices, setVoices] = useState<IndexTts2Voice[]>([]);
  const [available, setAvailable] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setIsLoading(true);
      try {
        const groups = await apiRequest<TtsVoiceGroup[]>("/tts/voices");
        if (cancelled) return;
        const all = Array.isArray(groups) ? groups : [];
        const withVoices = (id: string): TtsVoiceGroup | undefined =>
          all.find((group) => group.adapterId === id && (group.voices ?? []).length > 0);
        // indexTTS2 的参考音色（女声1/男声1）是产品音色；ChatTTS 抽卡音色仅作回退。
        const chosen = withVoices("indextts2") ?? withVoices("chattts");
        const list: IndexTts2Voice[] = [];
        for (const voice of chosen?.voices ?? []) {
          const id = String(voice.id ?? "").trim();
          if (!id) continue;
          list.push({
            id,
            label: String(voice.label ?? id),
            adapterId: chosen?.adapterId,
            previewUrl: voice.previewUrl,
          });
        }
        setVoices(list);
        setAvailable(Boolean(chosen));
      } catch {
        if (!cancelled) {
          setVoices([]);
          setAvailable(false);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchAudio = useCallback(async (url: string): Promise<Blob> => {
    // Handles both absolute and same-origin relative server URLs (/api).
    const response = await fetch(resolveServerUrl(url));
    if (!response.ok) throw new Error(`读取配音失败 (${response.status})`);
    return await response.blob();
  }, []);

  const adapterFor = useCallback(
    (voiceId?: string): string =>
      voices.find((voice) => voice.id === voiceId)?.adapterId ?? "indextts2",
    [voices],
  );

  const generate = useCallback(async (text: string, voiceId?: string, speed?: number): Promise<TtsAudioFile> => {
    const result = await apiRequest<{ url: string; uploadId?: string }>("/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voiceId, adapterId: adapterFor(voiceId), speed }),
    });
    return { blob: await fetchAudio(result.url), uploadId: result.uploadId };
  }, [adapterFor, fetchAudio]);

  const generateLong = useCallback(async (
    text: string,
    voiceId?: string,
    speed?: number,
    signal?: AbortSignal,
  ): Promise<TtsAudioFile> => {
    // 25k characters can take hours on CPU: create a background job and poll
    // it instead of holding one fragile HTTP request open.
    const created = await apiRequest<{ id: string }>("/tts/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        voiceId,
        adapterId: adapterFor(voiceId),
        speed,
        format: "mp3",
        // Lets the server link the finished audio to this project's draft,
        // even when the page is refreshed or closed while it runs.
        projectId: useProjectStore.getState().project?.id,
      }),
      signal,
    });
    let pollFailures = 0;
    for (;;) {
      await sleep(5_000, signal);
      let job: TtsJobView;
      try {
        job = await apiRequest<TtsJobView>(`/tts/jobs/${created.id}`, { signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        // 0 = server unreachable, 404 = job not restored yet after a restart.
        // The server persists and requeues jobs, so wait for it to come back
        // instead of dropping a task that is still 进行中.
        const status = error instanceof ServerApiError ? error.status : 0;
        if ((status === 0 || status === 404) && pollFailures < 60) {
          pollFailures += 1;
          continue;
        }
        throw error;
      }
      pollFailures = 0;
      if (job.status === "done") {
        if (!job.url) throw new Error("配音任务完成但没有返回音频");
        return { blob: await fetchAudio(job.url), uploadId: job.uploadId };
      }
      if (job.status === "failed") throw new Error(job.error || "配音失败");
    }
  }, [adapterFor, fetchAudio]);

  return { available, voices, isLoading, generate, generateLong };
}
