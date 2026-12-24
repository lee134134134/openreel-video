import { useCallback, useEffect, useState } from "react";
import { apiRequest, resolveServerUrl } from "../../../../services/server-ai/api";
import { saveScriptAudio, ttsWorkspaceId } from "../../../../services/server-ai/tts";
import { useTtsAudioStore } from "../../../../stores/tts-store";

/** One row of GET /tts/jobs. */
export interface TtsJobSummary {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  chars: number;
  /** 0..1 across synthesized chunks. */
  progress: number;
  chunkDone?: number;
  chunkTotal?: number;
  elapsedSec: number;
  etaSec?: number;
  durationSec?: number;
  url?: string;
  uploadId?: string;
  error?: string;
  /** Text-integrity warnings for the job's input text. */
  warnings?: string[];
  /** Narration cue timestamps for automatic subtitles. */
  cues?: Array<{ index: number; text: string; startTime: number; endTime: number }>;
  voiceId?: string;
  /** Failed/cancelled job whose source text was retained and can be re-queued. */
  retryable?: boolean;
  /** Queued/running job that can be stopped. */
  cancellable?: boolean;
  attempts?: number;
  endpoints?: string[];
  lastEndpoint?: string;
  endpointsHit?: string[];
  createdAt: number;
  updatedAt: number;
}

const POLL_MS = 3_000;
/** Finished jobs older than this are not worth showing in the panel. */
const RECENT_MS = 60 * 60 * 1000;

/**
 * Tracks the server-side TTS jobs. The server owns the queue (and persists it
 * across restarts), so this hook only mirrors it: after a project restore or a
 * panel remount the running job is visible again without knowing its id.
 */
export function useTtsJobs(): {
  jobs: TtsJobSummary[];
  activeJobs: TtsJobSummary[];
  recentJobs: TtsJobSummary[];
  loading: boolean;
  error: string | null;
  loadResult: (job: TtsJobSummary) => Promise<void>;
  retry: (job: TtsJobSummary) => Promise<void>;
  retryFromSegment: (job: TtsJobSummary, fromPosition: number) => Promise<void>;
  cancel: (job: TtsJobSummary) => Promise<void>;
} {
  const [jobs, setJobs] = useState<TtsJobSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;

    async function poll(): Promise<void> {
      if (cancelled || inFlight) return;
      inFlight = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        const list = await apiRequest<TtsJobSummary[]>("/tts/jobs");
        if (!cancelled) {
          setJobs(Array.isArray(list) ? list : []);
          setError(null);
        }
      } catch (err) {
        // Keep the last known list: after sleep/wake the server may still be
        // starting, and the job must not vanish from the panel.
        if (!cancelled) setError(err instanceof Error ? err.message : "无法读取配音任务");
      } finally {
        inFlight = false;
        if (!cancelled) {
          setLoading(false);
          schedule();
        }
      }
    }

    function schedule(): void {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void poll(), POLL_MS);
    }

    /** Sleep/wake leaves timers throttled: refresh immediately on return. */
    function kick(): void {
      if (document.visibilityState !== "visible") return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      void poll();
    }

    void poll();
    document.addEventListener("visibilitychange", kick);
    window.addEventListener("focus", kick);
    window.addEventListener("pageshow", kick);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", kick);
      window.removeEventListener("focus", kick);
      window.removeEventListener("pageshow", kick);
    };
  }, []);

  const loadResult = useCallback(async (job: TtsJobSummary): Promise<void> => {
    if (!job.url) return;
    const response = await fetch(resolveServerUrl(job.url));
    if (!response.ok) throw new Error(`读取配音失败 (${response.status})`);
    const blob = await response.blob();
    const projectId = ttsWorkspaceId();
    useTtsAudioStore.getState().setGeneratedAudio(blob, job.uploadId ?? null, projectId);
    // Loading a job result is an explicit choice: make it the workspace's
    // current audio so a refresh restores it automatically.
    void saveScriptAudio({
      projectId,
      uploadId: job.uploadId,
      url: job.url,
      durationSec: job.durationSec,
    }).catch((err: unknown) => console.warn("[TTS] 保存配音映射失败:", err));
  }, []);

  const retry = useCallback(async (job: TtsJobSummary): Promise<void> => {
    const updated = await apiRequest<TtsJobSummary>(`/tts/jobs/${job.id}/retry`, { method: "POST" });
    setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const retryFromSegment = useCallback(async (job: TtsJobSummary, fromPosition: number): Promise<void> => {
    const updated = await apiRequest<TtsJobSummary>(`/tts/jobs/${job.id}/retry`, {
      method: "POST",
      body: JSON.stringify({ fromPosition }),
    });
    setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const cancel = useCallback(async (job: TtsJobSummary): Promise<void> => {
    const updated = await apiRequest<TtsJobSummary>(`/tts/jobs/${job.id}/cancel`, { method: "POST" });
    setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const now = Date.now();
  const activeJobs = jobs.filter((job) => job.status === "running" || job.status === "queued");
  const recentJobs = jobs.filter(
    (job) =>
      (job.status === "done" || job.status === "failed" || job.status === "cancelled") &&
      now - Number(job.updatedAt ?? job.createdAt) < RECENT_MS,
  ).slice(0, 2);

  return { jobs, activeJobs, recentJobs, loading, error, loadResult, retry, retryFromSegment, cancel };
}
