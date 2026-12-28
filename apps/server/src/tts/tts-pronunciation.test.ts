import { describe, expect, it, afterEach } from "vitest";
import { applyPronunciationMap, prepareSpokenNarration } from "./tts-pronunciation";

describe("applyPronunciationMap", () => {
  const prev = process.env.TTS_PRONUNCIATION_MAP;
  afterEach(() => {
    if (prev === undefined) delete process.env.TTS_PRONUNCIATION_MAP;
    else process.env.TTS_PRONUNCIATION_MAP = prev;
  });

  it("replaces common M6 acronyms with speakable forms", () => {
    const out = applyPronunciationMap("OPC 和 FDE 用 AI Agent + MCP + RAG 落地。");
    expect(out).toContain("O P C");
    expect(out).toContain("F D E");
    expect(out).toContain("A I 智能体");
    expect(out).toContain("M C P");
    expect(out).toContain("R A G");
  });

  it("does not replace inside larger identifiers", () => {
    const out = applyPronunciationMap("openapi MCPs RAGGING");
    expect(out).toContain("openapi");
    expect(out).toContain("MCPs"); // boundary blocks partial token
    expect(out).toContain("RAGGING");
  });

  it("supports custom env map", () => {
    process.env.TTS_PRONUNCIATION_MAP = "Demo=演示名词,ABC=A B C";
    expect(applyPronunciationMap("Demo ABC")).toBe("演示名词 A B C");
  });

  it("pins polyphone readings for Chinese (káng not gāng)", () => {
    // User-reported: "没有哪一个工具能替你扛。" read a wrong reading.
    // Must use IndexTTS2 G2P annotation <字|拼音+声调数字>; bare pinyin (kang2)
    // gets split into latin phoneme tokens -> "alien" gibberish audio.
    expect(applyPronunciationMap("这些事，没有哪一个工具能替你扛。")).toContain("替你<扛|kang2>");
    expect(applyPronunciationMap("他硬扛住了压力")).toContain("硬<扛|kang2>住");
    expect(applyPronunciationMap("扛起责任")).toContain("<扛|kang2>起");
    // Other words untouched.
    expect(applyPronunciationMap("肩膀的负担")).toContain("<肩|jian1><膀|bang3>");
  });
});

describe("prepareSpokenNarration", () => {
  it("applies pronunciation map then spoken normalization for videogen narration (P0-2)", () => {
    const out = prepareSpokenNarration("OPC 用 LLM、FDE 和 API 构建 AI Agent");
    expect(out).toContain("O P C");
    expect(out).toContain("大语言模型");
    expect(out).toContain("F D E");
    expect(out).toContain("A P I");
    expect(out).toContain("A I 智能体");
    // terminal punctuation ensured for TTS
    expect(/[。！？.!?]$/.test(out)).toBe(true);
  });
});
