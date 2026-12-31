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
  // 段落首「一、Axion 1.0」组合在 CPU 档 indexTTS2 上确定性读错：
  // 「一、」读成「1.1」（数字+顿号歧义），且 G2P 标注合成后读成「Akexin」（轻读 a→e），
  // 25 字短段 verify sim 0.619/0.632 < 0.82 必然失败（实测）。
  // 写成中文「阿克西恩」会被连读塌缩成「阿克先」（3 字，sim 0.727 仍失败）；
  // 只有「阿克斯恩」（斯）能读出完整 4 字（实测 sim 0.783，配合数字写法 sim ≈ 0.95）。
  // 必须在 "Axion" 之前替换，避免先被下面的 G2P 映射吃掉。
  ["一、Axion 1.0", "第一部分，阿克斯恩 1.0"],
  ["一、Axion", "第一部分，阿克斯恩"],
  // CPU 档 indexTTS2 会把英文 "Python" 确定性错读（ASR 反复听成「拍色/拍档/拍摄…」，
  // 导致 text-verify 0.714/0.750 < 0.82 三次重试全挂）；用 G2P 标注钉死读音「派森」。
  ["Python", "<派|pai1><森|sen1>"],
  // 同理 "Axion"（字节 Agent 基座模型名，读 /ˈæk.si.ɒn/）被 CPU 档确定性读成
  // 「Action/E-action/以Action」（ASR 听成 D-Action/1Action/Eaction），sim 0.762/0.810 < 0.82；
  // 用 G2P 标注钉死读音「阿克西恩」。
  ["Axion", "<阿|a1><克|ke4><西|xi1><恩|en1>"],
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
 * serve.py _ZH_PRONUNCIATION_FIXES 保持同源）。
 *
 * 写法必须用 IndexTTS2 的 G2P 发音标注 `<字|拼音+声调数字>`（如 `<扛|kang2>`）：
 * 前端 TextNormalizer._protect_pronunciation_annotations 先保护该标注，
 * normalize 后由 infer 的 apply_pronunciation_annotations 转成
 * `<|SPECIAL_TOKEN_2|>KANG2<|SPECIAL_TOKEN_2|>`，模型按音素拼读。
 * 严禁直接写裸拼音（如「替你kang2」）——裸拼音会被 tokenizer 拆成英文字母
 * 音素 token，模型会读出「外星语」怪声（已在 tokenizer 层实证）。
 * 边界正则 (?<![A-Za-z0-9])…(?![A-Za-z0-9]) 对中文字符同样成立。
 */
const DEFAULT_ZH_PRONUNCIATION: Array<[string, string]> = [
  ["替你扛", "替你<扛|kang2>"], // káng 口语；gāng 仅文读（力能扛鼎）
  ["扛住", "<扛|kang2>住"],
  ["扛起", "<扛|kang2>起"],
  ["扛了", "<扛|kang2>了"],
  ["硬扛", "硬<扛|kang2>"],
  ["肩膀", "<肩|jian1><膀|bang3>"], // jiānbǎng；膀 多音（膀胱 páng）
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
