import type { AssemblySubtitleSpan } from "@openreel/plugin-sdk";

/**
 * One subtitle layout policy for every render path: bottom-center inside the
 * safe area, at most two short lines, font scaled from the shorter side.
 *
 * The policy is deliberately conservative ("内容精炼、字号克制"): a cue is
 * split into several timed cues instead of shrinking the font or truncating
 * text, so a long sentence is never cut mid-phrase.
 */
export interface SubtitleLayoutPolicy {
  readonly position: "bottom-center";
  readonly maxLines: number;
  readonly maxCjkCharsPerLine: number;
  readonly maxLatinCharsPerLine: number;
  readonly marginXRatio: number;
  readonly bottomMarginRatio: number;
  readonly fontRatio: number;
}

export const DEFAULT_SUBTITLE_LAYOUT: SubtitleLayoutPolicy = {
  position: "bottom-center",
  maxLines: 2,
  maxCjkCharsPerLine: 20,
  maxLatinCharsPerLine: 42,
  marginXRatio: 0.06,
  bottomMarginRatio: 0.06,
  fontRatio: 0.045,
};

const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const BREAK_PUNCTUATION = /[。！？；，、：,.!?;:…]$/;
const CLOSING_MARK = /^[”’」』）)\]】》]/;

export function isCjkText(value: string): boolean {
  return CJK_PATTERN.test(value);
}

export interface SubtitleLayoutMetrics {
  fontSize: number;
  marginV: number;
  marginX: number;
  safeWidth: number;
  maxCjkCharsPerLine: number;
  maxLatinCharsPerLine: number;
  maxLines: number;
}

/** Font size and safe-area metrics for one output resolution. */
export function subtitleLayoutMetrics(
  width: number,
  height: number,
  policy: SubtitleLayoutPolicy = DEFAULT_SUBTITLE_LAYOUT,
): SubtitleLayoutMetrics {
  const w = Math.max(2, width);
  const h = Math.max(2, height);
  const fontSize = Math.max(18, Math.round(Math.min(w, h) * policy.fontRatio));
  const marginV = Math.max(24, Math.round(h * policy.bottomMarginRatio));
  const marginX = Math.max(8, Math.round(w * policy.marginXRatio));
  const safeWidth = Math.max(fontSize * 6, w - marginX * 2);
  return {
    fontSize,
    marginV,
    marginX,
    safeWidth,
    // Never exceed a readable cap, even on a 4K canvas.
    maxCjkCharsPerLine: Math.max(8, Math.min(policy.maxCjkCharsPerLine, Math.floor(safeWidth / fontSize))),
    maxLatinCharsPerLine: Math.max(16, Math.min(policy.maxLatinCharsPerLine, Math.floor(safeWidth / (fontSize * 0.55)))),
    maxLines: policy.maxLines,
  };
}

export function maxCharsForText(text: string, metrics: SubtitleLayoutMetrics): number {
  return isCjkText(text) ? metrics.maxCjkCharsPerLine : metrics.maxLatinCharsPerLine;
}

interface Tokenized {
  units: string[];
  cjk: boolean;
}

function tokenize(text: string): Tokenized {
  const cjk = isCjkText(text);
  if (cjk) return { units: Array.from(text.replace(/\s+/g, "")), cjk };
  return { units: text.trim().split(/\s+/).filter(Boolean), cjk };
}

function unitsLength(units: string[], cjk: boolean): number {
  return cjk ? units.join("").length : units.join(" ").length;
}

/**
 * Split text into display lines that never exceed maxChars. Breaks prefer
 * punctuation boundaries once the line is half full, then keep whole Latin
 * words (a single oversized word is kept rather than cut).
 */
export function wrapSubtitleLines(text: string, maxChars: number): string[] {
  const limit = Math.max(4, Math.floor(maxChars));
  const { units, cjk } = tokenize(text);
  const lines: string[] = [];
  let current: string[] = [];
  units.forEach((unit, index) => {
    current.push(unit);
    const punctuated = BREAK_PUNCTUATION.test(unit);
    const nextIsClosing = index + 1 < units.length && CLOSING_MARK.test(units[index + 1]);
    const size = unitsLength(current, cjk);
    if (size >= limit || (punctuated && !nextIsClosing && size >= Math.ceil(limit / 2))) {
      lines.push(current.join(cjk ? "" : " "));
      current = [];
    }
  });
  if (current.length) {
    const tail = current.join(cjk ? "" : " ");
    const previous = lines[lines.length - 1];
    if (previous && !cjk && `${previous} ${tail}`.length <= limit) lines[lines.length - 1] = `${previous} ${tail}`;
    else lines.push(tail);
  }
  return lines;
}

/**
 * Re-time one span into readable cues: at most `maxLines` lines per cue, no
 * text dropped, timing distributed proportionally so cues stay contiguous and
 * cover the original span exactly.
 */
export function planSubtitleCues(
  span: AssemblySubtitleSpan,
  width: number,
  height: number,
  policy: SubtitleLayoutPolicy = DEFAULT_SUBTITLE_LAYOUT,
): AssemblySubtitleSpan[] {
  const startSec = Math.max(0, Number(span.startSec) || 0);
  const endSec = Math.max(startSec, Number(span.endSec) || startSec);
  const raw = String(span.text ?? "").replace(/\r\n/g, "\n").trim();
  if (!raw) return [];

  const metrics = subtitleLayoutMetrics(width, height, policy);
  const maxChars = maxCharsForText(raw, metrics);
  const lines = raw
    .split(/\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .flatMap((paragraph) => wrapSubtitleLines(paragraph, maxChars));

  const cueLines: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    current.push(line);
    if (current.length >= metrics.maxLines) {
      cueLines.push(current);
      current = [];
    }
  }
  if (current.length) cueLines.push(current);

  if (cueLines.length <= 1) return [{ ...span, startSec, endSec, text: cueLines[0]?.join("\n") ?? raw }];

  const weights = cueLines.map((cue) => Math.max(1, cue.join("").length));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const duration = endSec - startSec;
  let cumulative = 0;
  return cueLines.map((cue, index) => {
    const cueStart = startSec + (duration * cumulative) / totalWeight;
    cumulative += weights[index];
    const cueEnd = index === cueLines.length - 1 ? endSec : startSec + (duration * cumulative) / totalWeight;
    return { ...span, startSec: cueStart, endSec: Math.max(cueStart, cueEnd), text: cue.join("\n") };
  });
}

export interface SubtitleBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubtitleObstacle extends SubtitleBox {
  label: string;
}

/** Approximate rendered width: CJK ≈ 1em, Latin ≈ 0.55em, space ≈ 0.3em. */
export function measureSubtitleWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const char of text) {
    if (CJK_CHAR.test(char)) units += 1;
    else if (/\s/.test(char)) units += 0.3;
    else units += 0.55;
  }
  return units * fontSize;
}

/** Box the bottom-center subtitle occupies in one frame (for conflict checks). */
export function estimateSubtitleBox(
  text: string,
  width: number,
  height: number,
  metrics: SubtitleLayoutMetrics,
): SubtitleBox {
  const lines = text.split(/\n/).filter(Boolean);
  const lineCount = Math.max(1, lines.length);
  const lineHeight = Math.round(metrics.fontSize * 1.3);
  const textWidth = Math.min(metrics.safeWidth, Math.max(...lines.map((line) => measureSubtitleWidth(line, metrics.fontSize)), 0));
  return {
    x: Math.round((width - textWidth) / 2),
    y: height - metrics.marginV - lineHeight * lineCount,
    width: Math.round(textWidth),
    height: lineHeight * lineCount,
  };
}

export interface SubtitleConflict {
  kind: "too-long" | "too-many-lines" | "safe-area" | "overlap";
  message: string;
}

function intersects(a: SubtitleBox, b: SubtitleBox): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/**
 * Heuristic layout check: line length, line count, safe area and overlap with
 * bottom-area elements (lower-thirds, logos, progress bars). Run it before
 * burning subtitles so a crowded frame is reported instead of shipped.
 */
export function detectSubtitleConflicts(input: {
  text: string;
  width: number;
  height: number;
  policy?: SubtitleLayoutPolicy;
  obstacles?: SubtitleObstacle[];
}): SubtitleConflict[] {
  const { text, width, height } = input;
  const policy = input.policy ?? DEFAULT_SUBTITLE_LAYOUT;
  const metrics = subtitleLayoutMetrics(width, height, policy);
  const conflicts: SubtitleConflict[] = [];
  if (!String(text ?? "").trim() || width <= 0 || height <= 0) return conflicts;

  const maxChars = maxCharsForText(text, metrics);
  const rawLines = text.split(/\n+/).filter(Boolean);
  const wrapped = rawLines.flatMap((line) => wrapSubtitleLines(line, maxChars));
  const longest = Math.max(...wrapped.map((line) => line.length), 0);

  if (longest > maxChars) {
    conflicts.push({ kind: "too-long", message: `单行 ${longest} 字超过上限 ${maxChars}，会挤出安全区` });
  }
  if (wrapped.length > metrics.maxLines) {
    conflicts.push({ kind: "too-many-lines", message: `${wrapped.length} 行超过 ${metrics.maxLines} 行，建议拆分为多条字幕` });
  }

  const box = estimateSubtitleBox(wrapped.slice(0, metrics.maxLines).join("\n"), width, height, metrics);
  if (box.x < metrics.marginX || box.x + box.width > width - metrics.marginX || box.y < 0) {
    conflicts.push({ kind: "safe-area", message: "字幕估算位置超出左右/底部安全区" });
  }
  for (const obstacle of input.obstacles ?? []) {
    if (intersects(box, obstacle)) {
      conflicts.push({ kind: "overlap", message: `字幕与「${obstacle.label}」重叠` });
    }
  }
  return conflicts;
}
