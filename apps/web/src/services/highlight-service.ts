import { analyzeAudioForHighlights, type TranscriptWord } from "@openreel/core";
import { apiRequest } from "./server-ai/api";

export interface HighlightResult {
  start: number;
  end: number;
  score: number;
  title: string;
  reason: string;
}

export interface HighlightPreferences {
  targetClipCount: number;
  minClipDuration: number;
  maxClipDuration: number;
  contentType: string;
  /** Optional user intent, e.g. "挑选产品卖点和金句". */
  prompt?: string;
  /** Use server LLM semantic ranking when transcript/candidates exist. */
  useSemantic?: boolean;
}

const DEFAULT_PREFERENCES: HighlightPreferences = {
  targetClipCount: 5,
  minClipDuration: 5,
  maxClipDuration: 60,
  contentType: "video",
  useSemantic: true,
};

type ProgressCallback = (phase: string, progress: number, message: string) => void;

interface TranscriptSpan {
  start: number;
  end: number;
  text: string;
}

function transcriptSpans(words: TranscriptWord[]): TranscriptSpan[] {
  if (!words.length) return [];
  const spans: TranscriptSpan[] = [];
  let current: TranscriptSpan = { start: words[0].start, end: words[0].end, text: words[0].text };
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    const gap = word.start - current.end;
    const tooLong = current.text.length > 80 || current.end - current.start > 12;
    if (gap > 1.2 || tooLong) {
      spans.push({ ...current, text: current.text.trim() });
      current = { start: word.start, end: word.end, text: word.text };
    } else {
      current.end = Math.max(current.end, word.end);
      current.text += /[\s\p{P}]/u.test(word.text[0] ?? "") ? word.text : ` ${word.text}`;
    }
  }
  if (current.text.trim()) spans.push({ ...current, text: current.text.trim() });
  return spans;
}

function localCandidates(
  audioBuffer: AudioBuffer,
  transcript: TranscriptWord[],
  prefs: HighlightPreferences,
): { candidates: HighlightResult[]; duration: number; spans: TranscriptSpan[] } {
  const analysis = analyzeAudioForHighlights(audioBuffer, transcript);
  const usable = analysis.segments.filter((segment) => !segment.isSilence);
  if (usable.length === 0) return { candidates: [], duration: analysis.duration, spans: transcriptSpans(transcript) };

  const windowDuration = Math.min(prefs.maxClipDuration, Math.max(prefs.minClipDuration, 15));
  const maxRms = Math.max(...usable.map((segment) => segment.rmsDb));
  const minRms = Math.min(...usable.map((segment) => segment.rmsDb));
  const rmsRange = Math.max(maxRms - minRms, 1);

  const candidates = usable.map((anchor) => {
    const start = Math.min(Math.max(0, anchor.start - windowDuration / 3), Math.max(0, analysis.duration - windowDuration));
    const end = Math.min(analysis.duration, start + windowDuration);
    const windowSegments = usable.filter((segment) => segment.end > start && segment.start < end);
    const energy = windowSegments.reduce((total, segment) => total + (segment.rmsDb - minRms) / rmsRange, 0) / Math.max(windowSegments.length, 1);
    const speech = windowSegments.reduce((total, segment) => total + segment.speechRate, 0) / Math.max(windowSegments.length, 1);
    const score = Math.min(10, Math.max(1, 1 + energy * 7 + Math.min(speech, 2) * 1));
    return { start, end, score };
  });

  const selected: HighlightResult[] = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    const overlaps = selected.some((item) => candidate.start < item.end && candidate.end > item.start);
    if (overlaps) continue;
    selected.push({
      ...candidate,
      title: `精彩片段 ${selected.length + 1}`,
      reason: transcript.length > 0 ? "本地音频能量强，且有语音活动" : "本地音频能量强",
    });
    if (selected.length >= Math.max(prefs.targetClipCount * 2, 12)) break;
  }
  return { candidates: selected.sort((a, b) => a.start - b.start), duration: analysis.duration, spans: transcriptSpans(transcript) };
}

async function semanticRerank(
  candidates: HighlightResult[],
  spans: TranscriptSpan[],
  duration: number,
  prefs: HighlightPreferences,
): Promise<HighlightResult[] | null> {
  if (!prefs.useSemantic) return null;
  if (candidates.length === 0) return null;
  try {
    const response = await apiRequest<{ highlights: HighlightResult[] }>("/llm/highlights", {
      method: "POST",
      body: JSON.stringify({
        transcript: spans.slice(0, 400),
        candidates: candidates.slice(0, 40),
        durationSec: duration,
        preferences: {
          targetClipCount: prefs.targetClipCount,
          minClipDuration: prefs.minClipDuration,
          maxClipDuration: prefs.maxClipDuration,
          prompt: prefs.prompt,
        },
      }),
    });
    const highlights = Array.isArray(response?.highlights) ? response.highlights : [];
    return highlights.length ? highlights : null;
  } catch {
    return null;
  }
}

export async function extractHighlights(
  audioBuffer: AudioBuffer,
  transcript: TranscriptWord[],
  preferences: Partial<HighlightPreferences> = {},
  onProgress?: ProgressCallback,
): Promise<HighlightResult[]> {
  const prefs = { ...DEFAULT_PREFERENCES, ...preferences };
  onProgress?.("analyze", 10, "正在分析音频能量…");
  const { candidates, duration, spans } = localCandidates(audioBuffer, transcript, prefs);
  if (candidates.length === 0) return [];

  onProgress?.("rank", 35, "正在本地排序候选片段…");
  const localTop = candidates.slice(0, prefs.targetClipCount);

  const canSemantic = prefs.useSemantic !== false && (spans.length > 0 || prefs.prompt);
  if (canSemantic) {
    onProgress?.("semantic", 65, "正在进行 AI 语义高光分析…");
    const semantic = await semanticRerank(candidates, spans, duration, prefs);
    if (semantic?.length) {
      onProgress?.("done", 100, "AI 语义高光已就绪");
      return semantic;
    }
  }

  onProgress?.("done", 100, "本地高光已就绪");
  return localTop.sort((a, b) => a.start - b.start);
}
