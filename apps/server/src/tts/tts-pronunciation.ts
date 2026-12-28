/**
 * M6 术语读音表：TTS 前把常见英文缩写替换成更稳定的中文读法，避免模型逐字母乱读。
 * 可用 TTS_PRONUNCIATION_MAP 覆盖/扩展，格式：JSON 对象或 `OPC=O P C,FDE=F D E`。
 */
const DEFAULT_PRONUNCIATION: Array<[string, string]> = [
  ["AI Agent", "A I 智能体"],
  ["AIGC", "A I G C"],
  ["MCP", "M C P"],
  ["RAG", "R A G"],
  ["LLM", "大语言模型"],
  ["ASR", "A S R"],
  ["OCR", "O C R"],
  ["TTS", "T T S"],
  ["I2V", "I 2 V"],
  ["T2V", "T 2 V"],
  ["FLF2V", "F L F 2 V"],
  ["API", "A P I"],
  ["SDK", "S D K"],
  ["CLI", "C L I"],
  ["GPU", "G P U"],
  ["CPU", "C P U"],
  ["NPU", "N P U"],
  ["URL", "U R L"],
  ["HTTP", "H T T P"],
  ["HTTPS", "H T T P S"],
  ["JSON", "J S O N"],
  ["SQL", "S Q L"],
  ["CSV", "C S V"],
  ["PDF", "P D F"],
  ["PPT", "P P T"],
  ["ROI", "R O I"],
  ["KPI", "K P I"],
  ["CRM", "C R M"],
  ["ERP", "E R P"],
  ["SaaS", "SaaS"],
  ["OPC", "O P C"],
  ["FDE", "F D E"],
];

/**
 * 中文多音字/易错字语境矫正（与 services/indextts2 的 glossary.yaml、
 * serve.py _ZH_PRONUNCIATION_FIXES 保持同源）。用「拼音+声调数字」写法
 * （kang2 = káng），IndexTTS2 前端会保护拼音标注，模型直接读指定读音。
 * 边界正则 (?<![A-Za-z0-9])…(?![A-Za-z0-9]) 对中文字符同样成立。
 */
const DEFAULT_ZH_PRONUNCIATION: Array<[string, string]> = [
  ["替你扛", "替你kang2"], // káng 口语；gāng 仅文读（力能扛鼎）
  ["扛住", "kang2住"],
  ["扛起", "kang2起"],
  ["扛了", "kang2了"],
  ["硬扛", "硬kang2"],
  ["肩膀", "jian1bang3"], // jiānbǎng；膀 多音（膀胱 páng）
];

export function loadPronunciationMap(): Array<[string, string]> {
  const raw = String(process.env.TTS_PRONUNCIATION_MAP ?? "").trim();
  if (!raw) return [...DEFAULT_PRONUNCIATION, ...DEFAULT_ZH_PRONUNCIATION];
  try {
    if (raw.startsWith("{")) {
      const obj = JSON.parse(raw) as Record<string, string>;
      const entries = Object.entries(obj).map(([k, v]) => [k, String(v)] as [string, string]);
      return entries.length ? entries : DEFAULT_PRONUNCIATION;
    }
  } catch {
    // fall through to k=v parsing
  }
  const entries = raw
    .split(",")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq <= 0) return null;
      return [part.slice(0, eq).trim(), part.slice(eq + 1).trim()] as [string, string];
    })
    .filter((v): v is [string, string] => Boolean(v?.[0]));
  return entries.length ? entries : DEFAULT_PRONUNCIATION;
}

import { ensureTerminalPunctuationForSpeech, toSpokenNarration } from "./spoken-text";

export function applyPronunciationMap(text: string): string {
  let out = String(text ?? "");
  const entries = [...loadPronunciationMap(), ...DEFAULT_ZH_PRONUNCIATION];
  for (const [from, to] of entries) {
    if (!from) continue;
    // Replace whole-token occurrences; keep case-insensitive match for Latin acronyms.
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "gi"), to);
  }
  return out;
}

/** Shared TTS pre-processing pipeline: pronunciation map -> spoken normalization -> terminal punctuation. */
export function prepareSpokenNarration(raw: string): string {
  const input = String(raw ?? "").trim();
  if (!input) return "";
  return ensureTerminalPunctuationForSpeech(toSpokenNarration(applyPronunciationMap(input)).trim());
}
