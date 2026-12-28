import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, RefreshCw, Volume2 } from "@/icons/lucide-compat";
import { resolveServerUrl } from "../../../services/server-ai/api";
import {
  createReviewedSegmentJob,
  getReviewedSegmentJob,
  mergeReviewedSegments,
  ttsWorkspaceId,
  type ReviewedSegmentJob,
} from "../../../services/server-ai/tts";

export interface ReviewedTtsSegment {
  key: string;
  text: string;
  jobId?: string;
  status: "idle" | ReviewedSegmentJob["status"];
  url?: string;
  durationSec?: number;
  accepted: boolean;
  needsRegeneration?: boolean;
  error?: string;
}

const MAX_SEGMENT_CHARS = 280;

/** Split on authored paragraphs/sentence boundaries, keeping each audio take short. */
export function splitForReviewedTts(script: string): string[] {
  const paragraphs = script
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const result: string[] = [];
  for (const paragraph of paragraphs) {
    const sentences = paragraph.split(/(?<=[。！？!?；;…])\s*/).filter(Boolean);
    let current = "";
    for (const sentence of sentences.length ? sentences : [paragraph]) {
      const units = [...sentence];
      const pieces: string[] = [];
      while (units.length > MAX_SEGMENT_CHARS) pieces.push(units.splice(0, MAX_SEGMENT_CHARS).join(""));
      if (units.length) pieces.push(units.join(""));
      for (const piece of pieces) {
        if (current && [...current].length + [...piece].length > MAX_SEGMENT_CHARS) {
          result.push(current.trim());
          current = "";
        }
        current += piece;
      }
    }
    if (current.trim()) result.push(current.trim());
  }
  return result;
}

function legacySessionKey(): string {
  return `openreel-reviewed-tts:${ttsWorkspaceId()}`;
}

function sessionKey(script: string): string {
  // Keep each exact script's review state independently, so reviewing another
  // draft cannot overwrite marks that should return when the user reopens it.
  let hash = 0x811c9dc5;
  for (let index = 0; index < script.length; index += 1) {
    hash ^= script.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${legacySessionKey()}:${(hash >>> 0).toString(16)}`;
}

function initialSegments(script: string): ReviewedTtsSegment[] {
  return splitForReviewedTts(script).map((text, index) => ({
    key: `${index}-${text.length}`,
    text,
    status: "idle",
    accepted: false,
  }));
}

function readSession(script: string): ReviewedTtsSegment[] {
  try {
    const storageKey = sessionKey(script);
    const raw = localStorage.getItem(storageKey) ?? localStorage.getItem(legacySessionKey());
    const saved = JSON.parse(raw ?? "null") as { script?: string; segments?: ReviewedTtsSegment[] } | null;
    if (saved?.script === script && Array.isArray(saved.segments)) {
      // Migrate sessions written before storage was namespaced per script.
      if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, JSON.stringify(saved));
      return saved.segments;
    }
  } catch {
    // Ignore damaged local state and start a fresh review session.
  }
  return initialSegments(script);
}

export const ReviewedTtsSegments: React.FC<{
  script: string;
  voiceId: string;
  emotion: string;
  bgmMood?: string;
}> = ({ script, voiceId, emotion, bgmMood }) => {
  const [segments, setSegments] = useState<ReviewedTtsSegment[]>(() => readSession(script));
  const [merged, setMerged] = useState<{ url: string; filename: string; durationSec: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const segmentsRef = useRef(segments);
  const scriptRef = useRef(script);

  const updateSegments = (next: ReviewedTtsSegment[]): void => {
    segmentsRef.current = next;
    setSegments(next);
    try {
      localStorage.setItem(sessionKey(scriptRef.current), JSON.stringify({ script: scriptRef.current, segments: next }));
    } catch {
      setError("浏览器无法保存分段审核进度；刷新页面可能丢失此进度。");
    }
  };

  useEffect(() => {
    scriptRef.current = script;
    const restored = readSession(script);
    segmentsRef.current = restored;
    setSegments(restored);
    setMerged(null);
    setError(null);
    // The local session is scoped to the exact script; changing the script
    // never carries accepted takes over to different narration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script]);

  useEffect(() => {
    const ids = segments.filter((segment) => segment.jobId && (segment.status === "queued" || segment.status === "running"));
    if (!ids.length) return;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const updated = await Promise.all(ids.map(async (segment) => {
        try {
          return { key: segment.key, job: await getReviewedSegmentJob(segment.jobId!) };
        } catch {
          return null;
        }
      }));
      if (cancelled) return;
      const byKey = new Map(updated.filter((item): item is NonNullable<typeof item> => Boolean(item)).map((item) => [item.key, item.job]));
      const latest = segmentsRef.current.map((segment) => {
        const job = byKey.get(segment.key);
        if (!job) return segment;
        return {
          ...segment,
          status: job.status,
          url: job.url,
          durationSec: job.durationSec,
          error: job.error,
        };
      });
      updateSegments(latest);
    };
    void poll();
    const timer = setInterval(() => void poll(), 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // Poll based on job IDs/status changes, not array identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments.map((segment) => `${segment.key}:${segment.jobId ?? ""}:${segment.status}`).join("|")]);

  const pendingCount = useMemo(
    () => segments.filter((segment) => segment.jobId && (segment.status === "queued" || segment.status === "running")).length,
    [segments],
  );
  const readyToMerge = segments.length > 0 && segments.every(
    (segment) => segment.status === "done" && segment.accepted && !segment.needsRegeneration,
  );

  const generateOne = async (index: number): Promise<void> => {
    const segment = segmentsRef.current[index];
    if (!segment || !segment.text.trim()) return;
    setBusy(true);
    setError(null);
    setMerged(null);
    try {
      const job = await createReviewedSegmentJob({
        text: segment.text.trim(),
        projectId: ttsWorkspaceId(),
        voiceId,
        emotion,
        forceRegenerate: Boolean(segment.jobId),
        ...(bgmMood ? { bgmMood } : {}),
      });
      const next = [...segmentsRef.current];
      next[index] = {
        ...next[index],
        jobId: job.id,
        status: "queued",
        accepted: false,
        needsRegeneration: false,
        url: undefined,
        error: undefined,
      };
      updateSegments(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建分段配音任务失败");
    } finally {
      setBusy(false);
    }
  };

  const generateAll = async (): Promise<void> => {
    if (!segmentsRef.current.length || !voiceId) return;
    setBusy(true);
    setError(null);
    setMerged(null);
    try {
      // Requests are enqueued in script order; the server serializes all local
      // TTS work behind its shared GPU/CPU job queue.
      for (let index = 0; index < segmentsRef.current.length; index += 1) {
        const segment = segmentsRef.current[index];
        if (segment.jobId && segment.status === "done" && !segment.needsRegeneration) continue;
        if (!segment.text.trim()) continue;
        const job = await createReviewedSegmentJob({
          text: segment.text.trim(),
          projectId: ttsWorkspaceId(),
          voiceId,
          emotion,
          forceRegenerate: Boolean(segment.jobId),
          ...(bgmMood ? { bgmMood } : {}),
        });
        const next = [...segmentsRef.current];
        next[index] = {
          ...next[index],
          jobId: job.id,
          status: "queued",
          accepted: false,
          needsRegeneration: false,
          url: undefined,
          error: undefined,
        };
        updateSegments(next);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建分段配音任务失败");
    } finally {
      setBusy(false);
    }
  };

  const merge = async (): Promise<void> => {
    if (!readyToMerge) return;
    setBusy(true);
    setError(null);
    try {
      const result = await mergeReviewedSegments({
        projectId: ttsWorkspaceId(),
        jobIds: segments.map((segment) => segment.jobId!),
      });
      setMerged(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "合并分段音频失败");
    } finally {
      setBusy(false);
    }
  };

  if (!script.trim()) return null;

  return (
    <section className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-2.5" aria-label="分段试听与审核">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-[11px] font-semibold text-fg">分段试听与审核</div>
          <div className="text-[9px] text-fg-2">逐段试听；标记会自动保存在此浏览器，刷新后可恢复。所有段确认后再手动合并。</div>
        </div>
        <Volume2 size={14} className="shrink-0 text-primary" aria-hidden />
      </div>
      <div className="flex items-center justify-between gap-2 text-[9px] text-fg-2">
        <span>{segments.length} 段 · 已确认 {segments.filter((segment) => segment.accepted).length}/{segments.length}</span>
        {pendingCount > 0 && <span>排队/生成中 {pendingCount} 段</span>}
      </div>
      {segments.length > 0 && (
        <button
          type="button"
          className="w-full rounded-md bg-primary px-3 py-2 text-[10px] font-medium text-white disabled:opacity-50"
          onClick={() => void generateAll()}
          disabled={busy || !voiceId || pendingCount > 0 || segments.every((segment) => segment.jobId && segment.status === "done" && !segment.needsRegeneration)}
        >
          {busy ? "提交中…" : segments.some((segment) => segment.jobId) ? "生成未完成 / 已修改的段落" : "开始分段生成语音"}
        </button>
      )}
      <div className="max-h-[34vh] space-y-2 overflow-y-auto pr-0.5">
        {segments.map((segment, index) => (
          <article key={segment.key} className="space-y-1.5 rounded border border-border/70 bg-bg-1 p-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-medium text-fg">第 {index + 1} 段 · {segment.status === "done" ? "已生成" : segment.status === "running" ? "生成中" : segment.status === "queued" ? "排队中" : segment.status === "failed" ? "失败" : "待生成"}</span>
              {segment.accepted && <span className="inline-flex items-center gap-1 text-[9px] text-green-400"><Check size={11} aria-hidden />已确认</span>}
            </div>
            <textarea
              aria-label={`第 ${index + 1} 段口播文本`}
              value={segment.text}
              rows={Math.min(5, Math.max(2, Math.ceil([...segment.text].length / 70)))}
              onChange={(event) => {
                const next = [...segmentsRef.current];
                next[index] = { ...next[index], text: event.target.value, accepted: false, needsRegeneration: true };
                updateSegments(next);
                setMerged(null);
              }}
              className="w-full resize-y rounded border border-border bg-bg-2 px-2 py-1.5 text-[10px] leading-relaxed text-fg"
            />
            {segment.url && segment.status === "done" && (
              <audio className="h-8 w-full" controls preload="none" src={resolveServerUrl(segment.url)} aria-label={`试听第 ${index + 1} 段音频（对应上方文字）`} />
            )}
            {segment.error && <p className="text-[9px] text-red-400">{segment.error}</p>}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[9px] text-fg disabled:opacity-50"
                disabled={busy || !segment.text.trim() || segment.status === "queued" || segment.status === "running"}
                onClick={() => void generateOne(index)}
              >
                {segment.status === "failed" || segment.needsRegeneration ? <RefreshCw size={10} aria-hidden /> : <Volume2 size={10} aria-hidden />}
                {segment.jobId ? "按这段文字重新生成语音" : "按这段文字生成语音"}
              </button>
              <button
                type="button"
                aria-pressed={segment.accepted}
                aria-label={`第 ${index + 1} 段${segment.accepted ? "已确认，点击取消确认" : "未确认，点击确认"}`}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[9px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 disabled:opacity-50 ${
                  segment.accepted
                    ? "border-emerald-500 bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-500/30"
                    : "border-border bg-bg-1 text-fg hover:bg-bg-2"
                }`}
                disabled={segment.status !== "done" || Boolean(segment.needsRegeneration)}
                onClick={() => {
                  const next = [...segmentsRef.current];
                  next[index] = { ...next[index], accepted: !next[index].accepted };
                  updateSegments(next);
                }}
              >
                <Check size={10} aria-hidden />{segment.accepted ? "已确认 · 取消确认" : "这段可以"}
              </button>
              {segment.status === "queued" || segment.status === "running" ? <Loader2 size={12} className="animate-spin text-primary" aria-label="语音生成中" /> : null}
            </div>
          </article>
        ))}
      </div>
      {segments.length > 0 && (
        <button
          type="button"
          className="w-full rounded-md border border-primary/40 px-3 py-2 text-[10px] font-medium text-primary disabled:opacity-50"
          disabled={!readyToMerge || busy}
          onClick={() => void merge()}
        >
          {busy && readyToMerge ? "正在合并…" : readyToMerge ? "全部审核通过 · 合并成 MP3" : "确认每一段后即可合并 MP3"}
        </button>
      )}
      {merged && (
        <div className="space-y-1 rounded border border-green-500/30 bg-green-500/5 p-2 text-[10px]">
          <p className="text-green-400">已合并 MP3（{Math.round(merged.durationSec)} 秒）。不会自动加入时间线或发布。</p>
          <audio className="h-8 w-full" controls preload="none" src={resolveServerUrl(merged.url)} aria-label="试听合并后的 MP3" />
          <a className="inline-block text-primary underline" href={resolveServerUrl(merged.url)} download={merged.filename}>下载完整 MP3</a>
        </div>
      )}
      {error && <p role="alert" className="text-[9px] text-red-400">{error}</p>}
    </section>
  );
};

export default ReviewedTtsSegments;
