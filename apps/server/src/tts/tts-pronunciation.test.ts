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
