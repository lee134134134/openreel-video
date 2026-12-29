import { describe, expect, it } from "vitest";
import { analyzeTextAlignment, checkCriticalTokens, normalizeForCompare, normalizePronunciationEquivalence, textMismatchSignature, textSimilarity } from "./tts-verify";

describe("normalizeForCompare", () => {
  it("keeps chinese/letters/numbers and strips punctuation/space", () => {
    expect(normalizeForCompare("你好，世界！ Hello 123.")).toBe("你好世界hello123");
  });
});

describe("pronunciation equivalence and critical tokens", () => {
  it("treats 大语言模型 and LLM as equivalent during ASR verification", () => {
    expect(normalizePronunciationEquivalence("使用大语言模型")).toBe(normalizePronunciationEquivalence("使用LLM"));
    expect(textSimilarity("这是大语言模型测试", "这是LLM测试")).toBe(1);
  });

  it("normalizes Traditional Chinese ASR output before comparing with Simplified source text", () => {
    const expected = "比如数据库访问必须经过仓库层，也就是Repository层。";
    const transcript = "比如數據庫訪問必須經過倉庫層,也就是Repository層。";
    expect(textSimilarity(expected, transcript)).toBe(1);
  });

  it("flags missing multi-digit numbers", () => {
    expect(checkCriticalTokens("2026年目标720p输出", "2026年目标720p输出")).toEqual([]);
    expect(checkCriticalTokens("2026年目标720p输出", "二零二五年目标高清输出")).toEqual(["2026", "720"]);
  });
});

describe("textSimilarity", () => {
  it("returns 1 for identical normalized text", () => {
    expect(textSimilarity("你好世界", "你好，世界！")).toBe(1);
  });
  it("returns high score for minor ASR drift", () => {
    const sim = textSimilarity("这是M6原生MPS配音测试。", "你好,这是M6原声NPS配音测试。");
    expect(sim).toBeGreaterThan(0.6);
  });
  it("does not over-penalize one substituted character in a short transcript", () => {
    const sim = textSimilarity("这是一段短文本测试", "这是一段短文本测验");
    expect(sim).toBeCloseTo(8 / 9, 5);
    expect(sim).toBeGreaterThan(0.82);
  });
  it("still rejects multiple character errors below the text gate", () => {
    expect(textSimilarity("这是一段短文本测试", "这是一段错文本测验")).toBeLessThan(0.82);
  });
  it("returns low score for unrelated text", () => {
    const sim = textSimilarity("这是通过服务端接口合成的测试。", "今天天气非常好我们去公园散步吧");
    expect(sim).toBeLessThan(0.3);
  });
});


describe("analyzeTextAlignment (local garble gate)", () => {
  it("reports no mismatch for identical normalized text", () => {
    const result = analyzeTextAlignment("你好，世界！", "你好世界");
    expect(result.longestMismatch).toBeUndefined();
  });

  it("keeps normal homophone ASR drift short", () => {
    const result = analyzeTextAlignment("等到上线以后再补地基", "登到上线以后再补地机");
    expect(result.longestMismatch?.length ?? 0).toBeLessThanOrEqual(2);
  });

  it("finds a garbled sentence even when global similarity stays high", () => {
    const filler = "系统里还有不少看不见的活，比如出了错怎么办，比如并发请求一下子冲上来怎么办，比如资源用完了谁来释放。这些问题，AI 不一定会主动想到。";
    const expected = filler.repeat(4) + "它更擅长把眼前这条路走通，却不一定会抬头看路边有没有坑。" + filler.repeat(4);
    const transcript =
      filler.repeat(4) +
      "它更擅长把眼前这条路走通，却不应为的定会退台台Kibay代部的部个会对不足为铁控为铁自在开控我们还跟PonPon文坑玩看。" +
      filler.repeat(4);
    expect(textSimilarity(expected, transcript)).toBeGreaterThan(0.82);
    const result = analyzeTextAlignment(expected, transcript);
    expect(result.longestMismatch?.length ?? 0).toBeGreaterThanOrEqual(8);
    expect(result.longestMismatch?.expectedText).toContain("抬头");
  });
});

describe("textMismatchSignature (P1-4 same-position misread)", () => {
  it("is stable for the same wrong transcript and flags repeated same-position misread", () => {
    const a = textMismatchSignature({
      similarity: 0.41,
      transcript: "打开二个面板",
      missingTokens: ["2"],
      issues: ["text-mismatch: 转写相似度 0.410 < 0.82，疑似错读/漏读/幻觉"],
    });
    const b = textMismatchSignature({
      similarity: 0.409,
      transcript: "打开二个面板",
      missingTokens: ["2"],
      issues: ["text-mismatch: 转写相似度 0.409 < 0.82，疑似错读/漏读/幻觉"],
    });
    const different = textMismatchSignature({
      similarity: 0.62,
      transcript: "打开两个面板然后继续",
      missingTokens: [],
      issues: ["transcript-too-long: 转写长度比 1.90（19/10），疑似幻觉/重复"],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(different);
  });
});
