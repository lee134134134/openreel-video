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

  it("pins the Python reading with a G2P annotation (segment-22 regression)", () => {
    // CPU 档 indexTTS2 对英文 "Python" 确定性错读（ASR 听成「拍色/拍档…」），
    // 用 G2P 标注钉死「派森」；大小写不敏感、不误伤内嵌 token。
    expect(applyPronunciationMap("产品偏数据处理，就选 Python。")).toContain("<派|pai1><森|sen1>");
    expect(applyPronunciationMap("learn python basics")).toContain("<派|pai1><森|sen1>");
    expect(applyPronunciationMap("pythons 复数")).toBe("pythons 复数");
  });

  it("pins the Axion reading with a G2P annotation (segment-6 regression)", () => {
    // CPU 档 indexTTS2 把 "Axion"（/ˈæk.si.ɒn/，字节 Agent 基座模型）确定性读成
    // "Action"/"E-action"（ASR 听成 D-Action/Eaction/AXIE…），text-verify 0.810 < 0.82；
    // 用 G2P 标注钉死「阿克西恩」。大小写不敏感、不误伤内嵌 token。
    // 段首「一、Axion 1.0」组合整体稳定化（「一、」读成 1.1、G2P 读成 Akexin 双重错读），
    // 独立 Axion 仍走 G2P 标注。
    expect(applyPronunciationMap("一、Axion 1.0：流程变简单了，难的还是数据。"))
      .toBe("第一部分，阿克斯恩 1.0：流程变简单了，难的还是数据。");
    expect(applyPronunciationMap("Axion foundation model")).toContain("<阿|a1><克|ke4><西|xi1><恩|en1>");
    expect(applyPronunciationMap("axions 复数")).toBe("axions 复数");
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
