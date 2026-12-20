/**
 * Sentence-aware chunking for long TTS scripts.
 *
 * A 15k-character oral script cannot be synthesized in one model call: local
 * indexTTS2 inference grows super-linearly with input length, memory spikes,
 * and one failure loses the whole run. Splitting into short, punctuation-
 * aligned chunks keeps every request inside the model's comfortable window,
 * lets failures retry per chunk, and makes caching repeated segments possible.
 *
 * Rules:
 * - never cut inside a latin word or number,
 * - prefer terminal punctuation, then commas, then a hard boundary,
 * - keep every chunk within `maxChars`,
 * - preserve the original characters (no rewriting, only grouping).
 */

function isLatinWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Keep punctuation attached to the sentence it closes.
    const parts = trimmed.split(/(?<=[。！？!?…；;])/);
    for (const part of parts) {
      const sentence = part.trim();
      if (sentence) out.push(sentence);
    }
  }
  return out;
}

function hardSplit(sentence: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > maxChars) {
    let cut = maxChars;
    // Do not split a latin word / number across chunks.
    while (cut > 1 && isLatinWordChar(rest[cut - 1]) && isLatinWordChar(rest[cut])) cut -= 1;
    if (cut <= 1) cut = maxChars;
    // Prefer a natural pause boundary before the hard limit.
    const windowStart = Math.floor(maxChars * 0.45);
    const window = rest.slice(windowStart, cut);
    const punctAt = Math.max(
      window.lastIndexOf("。"),
      window.lastIndexOf("！"),
      window.lastIndexOf("？"),
      window.lastIndexOf("；"),
      window.lastIndexOf("，"),
      window.lastIndexOf("、"),
      window.lastIndexOf("："),
      window.lastIndexOf("!"),
      window.lastIndexOf("?"),
      window.lastIndexOf(";"),
      window.lastIndexOf(","),
      window.lastIndexOf(":"),
    );
    if (punctAt >= 0) {
      cut = windowStart + punctAt + 1;
    } else {
      const space = rest.lastIndexOf(" ", cut);
      if (space > maxChars * 0.6) cut = space + 1;
    }
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

function splitClauses(sentence: string, maxChars: number): string[] {
  if (sentence.length <= maxChars) return [sentence];
  const out: string[] = [];
  const parts = sentence.split(/(?<=[，,、：:])/);
  for (const part of parts) {
    const clause = part.trim();
    if (!clause) continue;
    if (clause.length <= maxChars) out.push(clause);
    else out.push(...hardSplit(clause, maxChars));
  }
  return out;
}

/** Merge neighbouring fragments while the result stays within maxChars. */
function mergeFragments(fragments: string[], maxChars: number): string[] {
  const out: string[] = [];
  for (const fragment of fragments) {
    const last = out[out.length - 1];
    if (last !== undefined && last.length + fragment.length <= maxChars) {
      out[out.length - 1] = last + fragment;
    } else {
      out.push(fragment);
    }
  }
  return out;
}

export interface ChunkOptions {
  /** Hard upper bound per chunk. */
  maxChars?: number;
  /** Fragments below this are folded into a neighbour when it fits. */
  minChars?: number;
}

export function splitTtsChunks(input: string, options: ChunkOptions = {}): string[] {
  const text = String(input ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  const maxChars = Math.max(40, Math.floor(options.maxChars ?? 320));
  const minChars = Math.max(0, Math.min(options.minChars ?? 60, maxChars));

  const sentences = splitSentences(text);
  const fragments = sentences.flatMap((sentence) => splitClauses(sentence, maxChars));
  const merged = mergeFragments(fragments, maxChars);

  // Fold a tiny trailing chunk into the previous one when it still fits, or
  // split the pair evenly so neither side is starved.
  const last = merged[merged.length - 1];
  const prev = merged[merged.length - 2];
  if (last !== undefined && prev !== undefined && last.length < minChars) {
    if (prev.length + last.length <= maxChars) {
      merged.splice(merged.length - 2, 2, prev + last);
    } else {
      const combined = prev + last;
      const middle = Math.floor(combined.length / 2);
      let cut = middle;
      while (cut > 1 && isLatinWordChar(combined[cut - 1]) && isLatinWordChar(combined[cut])) cut -= 1;
      merged.splice(merged.length - 2, 2, combined.slice(0, cut), combined.slice(cut));
    }
  }

  return merged.filter((chunk) => chunk.trim().length > 0);
}

/** Stable content key for the synthesis cache. */
export function chunkCacheKey(
  chunk: string,
  options: Record<string, unknown>,
  extra = "",
): string {
  return JSON.stringify([chunk, options, extra]);
}
