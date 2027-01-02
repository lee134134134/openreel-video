import React, { useMemo, useState, useCallback } from "react";
import { ToolcraftButton as Button, ToolcraftIconButton as IconButton, ToolcraftNumberInputControl, ToolcraftText as Text } from "@openreel/ui";
import { Sparkles, Play, Check, Loader2 } from "@/icons/lucide-compat";
import type { TranscriptWord } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";
import { applyHighlightRanges } from "../../../services/highlight-apply";
import { extractHighlights, type HighlightResult, type HighlightPreferences } from "../../../services/highlight-service";

interface HighlightExtractorPanelProps { clipId: string; }

function wordsFromTextClips(clips: Array<{ startTime: number; duration: number; text: string }>): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  for (const clip of clips) {
    const tokens = String(clip.text ?? "").trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const start = Math.max(0, clip.startTime);
    const end = Math.max(start + 0.2, clip.startTime + Math.max(clip.duration, 0.2));
    const step = (end - start) / tokens.length;
    tokens.forEach((token, index) => {
      const wStart = start + step * index;
      words.push({ text: token, start: wStart, end: Math.min(end, wStart + step) });
    });
  }
  return words.sort((a, b) => a.start - b.start);
}

export const HighlightExtractorPanel: React.FC<HighlightExtractorPanelProps> = ({ clipId }) => {
  const [highlights, setHighlights] = useState<HighlightResult[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [phase, setPhase] = useState("");
  const [progress, setProgress] = useState(0);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");

  const project = useProjectStore((s) => s.project);
  const getMediaItem = useProjectStore((s) => s.getMediaItem);
  const getAllTextClips = useProjectStore((s) => s.getAllTextClips);
  const setPlayheadPosition = useTimelineStore((s) => s.setPlayheadPosition);

  const [preferences, setPreferences] = useState<HighlightPreferences>({
    targetClipCount: 5,
    minClipDuration: 5,
    maxClipDuration: 60,
    contentType: "video",
    useSemantic: true,
  });

  const clip = useMemo(() => project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId), [project, clipId]);

  const handleAnalyze = useCallback(async () => {
    if (!project || !clip) return;
    const mediaItem = getMediaItem(clip.mediaId);
    if (!mediaItem?.blob) { setError("未找到媒体，或媒体未加载"); return; }

    setIsProcessing(true); setError(null); setHighlights([]);
    try {
      setPhase("正在解码音频…"); setProgress(10);
      const arrayBuffer = await mediaItem.blob.arrayBuffer();
      const audioContext = new OfflineAudioContext(1, 44100, 44100);
      const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

      const clipStart = clip.startTime;
      const clipEnd = clip.startTime + clip.duration;
      const overlapping = getAllTextClips()
        .filter((t) => t.startTime < clipEnd && t.startTime + t.duration > clipStart)
        .map((t) => ({
          startTime: Math.max(0, t.startTime - clipStart),
          duration: Math.max(0.2, Math.min(t.startTime + t.duration, clipEnd) - Math.max(t.startTime, clipStart)),
          text: t.text || "",
        }));
      const transcript = wordsFromTextClips(overlapping);

      const results = await extractHighlights(audioBuffer, transcript, { ...preferences, prompt }, (phaseName, prog) => {
        setPhase(phaseName); setProgress(Math.round(prog));
      });
      setHighlights(results);
      setSelected(new Set(results.map((_, i) => i)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "分析失败");
    } finally {
      setIsProcessing(false); setPhase(""); setProgress(0);
    }
  }, [clip, project, getMediaItem, getAllTextClips, preferences, prompt]);

  const handlePreview = useCallback((highlight: HighlightResult) => { setPlayheadPosition((clip?.startTime ?? 0) + highlight.start); }, [setPlayheadPosition, clip?.startTime]);
  const toggleSelect = useCallback((index: number) => { setSelected((prev) => { const next = new Set(prev); if (next.has(index)) { next.delete(index); } else { next.add(index); } return next; }); }, []);
  const formatTime = (seconds: number): string => { const mins = Math.floor(seconds / 60); const secs = Math.floor(seconds % 60); return `${mins}:${secs.toString().padStart(2, "0")}`; };

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Text type="label" color="secondary" className="text-[10px] text-text-secondary">片段数</Text>
          <ToolcraftNumberInputControl label="片段数" isLabelHidden size="sm" width={48} min={1} max={20} value={preferences.targetClipCount} onChange={(value) => setPreferences((p) => ({ ...p, targetClipCount: value || 5 }))} className="w-12 px-1 py-0.5 text-[10px] bg-background-secondary border border-border rounded text-text-primary" />
          <Text type="label" color="secondary" className="text-[10px] text-text-secondary">最长</Text>
          <ToolcraftNumberInputControl label="最长时长" isLabelHidden size="sm" width={48} min={1} max={300} value={preferences.maxClipDuration} onChange={(value) => setPreferences((p) => ({ ...p, maxClipDuration: value || 60 }))} className="w-12 px-1 py-0.5 text-[10px] bg-background-secondary border border-border rounded text-text-primary" />
          <span className="text-[10px] text-text-muted">s</span>
        </div>
        <input aria-label="高光筛选提示" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="可选：例如“挑产品卖点/金句/情绪高潮”" className="w-full rounded border border-border bg-background-secondary px-2 py-1.5 text-[10px] text-text-primary placeholder:text-text-muted" />
        <label className="flex items-center gap-2 text-[10px] text-text-secondary">
          <input type="checkbox" checked={preferences.useSemantic !== false} onChange={(e) => setPreferences((p) => ({ ...p, useSemantic: e.target.checked }))} />
          使用 AI 语义分析（有字幕/提示词时更准）
        </label>
        <Button label={isProcessing ? `${phase} (${progress}%)` : "查找亮点"} icon={isProcessing ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Sparkles size={14} aria-hidden />} variant="primary" size="md" onClick={handleAnalyze} isDisabled={isProcessing} className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-primary hover:bg-primary/90 text-white rounded text-[11px] font-medium transition-colors disabled:opacity-50" />
        {error && <Text type="supporting" className="text-[10px] text-status-error">{error}</Text>}
      </div>
      {highlights.length > 0 && (
        <div className="space-y-1.5">
          {highlights.map((highlight, index) => (
            <div key={index} className={`p-2 rounded border transition-colors cursor-pointer ${selected.has(index) ? "bg-primary/10 border-primary/30" : "bg-background-tertiary border-transparent hover:border-border"}`} onClick={() => toggleSelect(index)}>
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-1.5">
                  <div className={`w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold text-white ${highlight.score >= 8 ? "bg-status-success" : highlight.score >= 5 ? "bg-primary" : "bg-gray-500"}`}>{highlight.score}</div>
                  <span className="text-[10px] text-text-primary font-medium truncate max-w-[140px]">{highlight.title}</span>
                </div>
                <div className="flex items-center gap-1">
                  <IconButton label="预览亮点" icon={<Play size={10} className="text-text-muted" aria-hidden />} variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); handlePreview(highlight); }} className="p-1 hover:bg-background-secondary rounded" />
                  {selected.has(index) && <Check size={12} className="text-primary" />}
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[9px] text-text-muted">{formatTime(highlight.start)} - {formatTime(highlight.end)}</span>
                <span className="text-[9px] text-text-muted italic truncate max-w-[120px]">{highlight.reason}</span>
              </div>
            </div>
          ))}
          <Button label={`应用 ${selected.size} 个亮点`} icon={<Check size={14} aria-hidden />} variant="primary" size="md" onClick={async () => { const selectedHighlights = highlights.filter((_, i) => selected.has(i)); await applyHighlightRanges(clipId, selectedHighlights.map((h) => ({ start: h.start, end: h.end }))); }} isDisabled={selected.size === 0} className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-status-success hover:bg-status-success text-white rounded text-[11px] font-medium transition-colors disabled:opacity-50" />
        </div>
      )}
    </div>
  );
};

export default HighlightExtractorPanel;
