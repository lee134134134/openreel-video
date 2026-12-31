/**
 * Markdown -> oral script planning.
 *
 * A long document cannot be rewritten into 15k+ characters of spoken copy in
 * one LLM call (output limits, truncation, lost structure). The document is
 * split into ordered sections, each section is rewritten with the full
 * context of its neighbours, and short results are expanded in further passes
 * until the script reaches the requested minimum.
 *
 * Everything here is pure so the chunking / merging / counting rules can be
 * tested without an LLM.
 */

import type { SkillInput } from "@openreel/plugin-sdk";
import { resolveSkillPromptText } from "../llm/workflow-skills";

export const DEFAULT_MIN_ORAL_CHARS = 5_000;
export const MAX_MIN_ORAL_CHARS = 60_000;
/** Characters of source Markdown sent to the model per section. */
export const SECTION_CHARS = 3_200;

/** Strip content that should never be narrated. */
export function cleanMarkdownForSpeech(markdown: string): string {
  return String(markdown ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^\s*[-*_]{3,}\s*$/gm, "\n")
    .replace(/^\s*>+\s?/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitLongBlock(block: string, maxChars: number): string[] {
  const sentences = block.split(/(?<=[。！？!?…；;])/);
  const out: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const part = sentence.trim();
    if (!part) continue;
    if (part.length > maxChars) {
      if (current) {
        out.push(current);
        current = "";
      }
      for (let offset = 0; offset < part.length; offset += maxChars) {
        out.push(part.slice(offset, offset + maxChars));
      }
      continue;
    }
    if (current && current.length + part.length > maxChars) {
      out.push(current);
      current = part;
    } else {
      current += part;
    }
  }
  if (current) out.push(current);
  return out;
}

/** Split a document into ordered sections of at most `maxChars` characters,
 * preferring paragraph boundaries. */
export function splitMarkdownSections(markdown: string, maxChars = SECTION_CHARS): string[] {
  const text = cleanMarkdownForSpeech(markdown);
  if (!text) return [];
  const limit = Math.max(200, Math.floor(maxChars));
  const blocks = text
    .split(/\n{2,}/)
    .flatMap((block) => (block.length <= limit ? [block.trim()] : splitLongBlock(block, limit)))
    .filter(Boolean);

  const sections: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (!current) {
      current = block;
    } else if (current.length + 2 + block.length <= limit) {
      current += `\n\n${block}`;
    } else {
      sections.push(current);
      current = block;
    }
  }
  if (current) sections.push(current);
  return sections;
}

/** Pick a source-section size so the initial parallel rewrite can already
 * reach `minChars` without waiting for serial expansion passes. A 25k-char
 * target over a short document becomes ~11 sections of ~2.4k target each. */
export function oralizeSectionMaxChars(
  markdown: string,
  minChars: number,
  targetChars = 2_400,
): number {
  const sourceChars = cleanMarkdownForSpeech(markdown).length;
  if (!sourceChars) return SECTION_CHARS;
  const perSectionTarget = Math.max(400, Math.floor(targetChars));
  const desiredSections = Math.max(1, Math.ceil(Math.max(0, minChars) / perSectionTarget));
  const perSectionSource = Math.floor(sourceChars / desiredSections);
  return Math.max(200, Math.min(SECTION_CHARS, perSectionSource));
}

/** Distribute the requested minimum across sections by source length, with a
 * floor so a short section still becomes a usable paragraph. */
export function sectionTargets(sourceLengths: readonly number[], minChars: number): number[] {
  const total = sourceLengths.reduce((sum, length) => sum + Math.max(1, length), 0) || 1;
  return sourceLengths.map((length) =>
    Math.max(700, Math.round((minChars * Math.max(1, length)) / total)),
  );
}

export const ORALIZE_SYSTEM_PROMPT = [
  "你是中文口播稿编剧，把文档改写成可以直接朗读的台词。",
  "口语化原则：短句为主（每句尽量不超过 20 字），像跟朋友聊天一样讲清楚；适当用语气词（“其实”“你看”“对吧”）和倒装句，比书面长句自然得多；用“你/我们”拉近距离，用自然的连接词过渡，不用书面腔、官话、套话。",
  "停顿原则：用标点控制节奏，句号长停、逗号短停；不要通篇逗号，长句拆成短句。",
  "忠实原则：保留原文的事实、数字、观点和顺序，不编造事实，不照抄长句，不做逐句翻译。",
  "朗读原则：不输出 Markdown、标题、列表、表格、括号注释、舞台提示或表情符号；缩写和英文术语第一次出现时用中文解释；每句以中文标点结尾。",
  "长度原则：按给定目标长度展开，通过解释、举例、类比、因果补充来达到，不要重复灌水。",
  "只输出口播正文，不要任何前言或说明。",
].join("\n");

export interface OralizeSectionInput {
  section: string;
  index: number;
  total: number;
  targetChars: number;
  style?: string;
  /** Active creative skills for oral-script writing. */
  skills?: SkillInput[];
  /** Routed workflow input/output contract text, when resolved by the server. */
  contract?: string;
}

function oralizeSystemPrompt(skills?: SkillInput[], contract?: string): string {
  return [ORALIZE_SYSTEM_PROMPT, resolveSkillPromptText(skills), contract]
    .filter(Boolean)
    .join("\n\n");
}

export function buildOralizeMessages(input: OralizeSectionInput): Array<{ role: "system" | "user"; content: string }> {
  const style = input.style?.trim() ? `\n风格要求：${input.style.trim()}` : "";
  return [
    { role: "system", content: oralizeSystemPrompt(input.skills, input.contract) },
    {
      role: "user",
      content: [
        `这是文档的第 ${input.index + 1}/${input.total} 段。请改写成约 ${input.targetChars} 字的口播台词，保持与前后文自然衔接。${style}`,
        "文档内容：",
        input.section,
      ].join("\n\n"),
    },
  ];
}

export interface ExpandSectionInput {
  script: string;
  targetChars: number;
  style?: string;
  /** Active creative skills for oral-script writing. */
  skills?: SkillInput[];
  /** Routed workflow input/output contract text, when resolved by the server. */
  contract?: string;
}

export function buildExpandMessages(input: ExpandSectionInput): Array<{ role: "system" | "user"; content: string }> {
  const style = input.style?.trim() ? `\n风格要求：${input.style.trim()}` : "";
  return [
    { role: "system", content: oralizeSystemPrompt(input.skills, input.contract) },
    {
      role: "user",
      content: [
        `下面这段口播稿还太短。请在保留全部信息和顺序的前提下扩写到约 ${input.targetChars} 字：`,
        "- 补充具体解释、例子、类比、前后因果，让听众更容易理解；",
        "- 保持口语化，不重复原句，不加标题、列表或舞台提示；",
        `- 只输出扩写后的完整口播正文。${style}`,
        "原文：",
        input.script,
      ].join("\n"),
    },
  ];
}

/** Split an oral script into expansion-sized slices at paragraph/sentence
 * boundaries so each expansion request stays within the model output limit. */
export function splitScriptSlices(script: string, maxChars = 1_600): string[] {
  const text = String(script ?? "").trim();
  if (!text) return [];
  const limit = Math.max(120, Math.floor(maxChars));
  const out: string[] = [];
  let current = "";
  for (const paragraph of text.split(/\n{2,}/)) {
    const blocks = paragraph.length <= limit ? [paragraph] : splitLongBlock(paragraph, limit);
    for (const block of blocks) {
      const value = block.trim();
      if (!value) continue;
      if (!current) current = value;
      else if (current.length + 2 + value.length <= limit) current += `\n\n${value}`;
      else {
        out.push(current);
        current = value;
      }
    }
  }
  if (current) out.push(current);
  return out;
}

/** Join rewritten sections, normalizing whitespace and keeping paragraphs. */
export function mergeOralScript(parts: readonly string[]): string {
  return parts
    .map((part) =>
      String(part ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/^#{1,6}\s*/gm, "")
        .replace(/^\s*[-*•]\s+/gm, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
    )
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

/** Soft upper bound: cut the tail at a sentence boundary instead of letting
 * an expansion pass overshoot the requested length.
 *
 * When `options.minChars` is provided, the script must still be a complete
 * article: only cut at a paragraph boundary that keeps at least `minChars`
 * spoken characters. If no such boundary exists (e.g. the overshoot lands in
 * the middle of a list or a closing section), keep the full script instead of
 * truncating mid-structure. */
export function trimScriptTo(
  script: string,
  maxChars: number,
  options?: { minChars?: number },
): string {
  const text = String(script ?? "");
  if (maxChars <= 0 || text.length <= maxChars) return text;
  if (options && options.minChars !== undefined) {
    const minimum = Math.max(0, Number(options.minChars) || 0);
    // A moderate overshoot is fine: keeping the complete article matters more
    // than the character target. Only trim when the overshoot gets large.
    if (text.length <= maxChars * 1.5) return text;
    const paragraphCut = text.lastIndexOf("\n\n", maxChars);
    if (paragraphCut > 0) {
      const candidate = text.slice(0, paragraphCut).trim();
      if (candidate.length > maxChars * 0.5 && spokenCharCount(candidate) >= minimum) {
        return candidate;
      }
    }
    return text;
  }
  const head = text.slice(0, maxChars);
  const marks = ["。", "！", "？", "!", "?", "…"];
  const cut = Math.max(...marks.map((mark) => head.lastIndexOf(mark)));
  return (cut >= maxChars * 0.5 ? head.slice(0, cut + 1) : head).trim();
}

/** Spoken length: whitespace is not spoken, so it does not count. */
export function spokenCharCount(script: string): number {
  return String(script ?? "").replace(/\s+/g, "").length;
}

/** Clamp a requested minimum into a safe range. */
export function normalizeMinChars(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_MIN_ORAL_CHARS;
  return Math.max(1_000, Math.min(MAX_MIN_ORAL_CHARS, Math.round(parsed)));
}
