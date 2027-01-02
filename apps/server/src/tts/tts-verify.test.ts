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

  it("folds ASR homophone drift of the pinned Python reading (segment-22 regression)", () => {
    // 真实回归：段 22「…就选 Python。」被 CPU 档模型确定性错读，ASR 反复听成
    // 「拍色/拍档/拍摄/拍桑/派增」，sim 0.714/0.750 < 0.82 三次重试全挂。
    // Python 现走「派森」G2P 读法；verify 侧把近音写法折叠到同一 token。
    const expected = "产品偏数据处理、模型推理或检索增强生成流程，就选 Python。";
    for (const garble of ["拍色", "拍档", "拍摄", "拍桑", "拍赞", "拍散", "派增", "派森"]) {
      const transcript = expected.replace("Python", garble);
      const sim = textSimilarity(expected, transcript);
      expect(sim, `garble=${garble}`).toBeGreaterThanOrEqual(0.82);
      const alignment = analyzeTextAlignment(expected, transcript);
      expect(alignment.longestMismatch?.length ?? 0, `garble=${garble}`).toBeLessThan(8);
    }
    // 原始失败样本：期望含「Python」，转写为「…就选拍色」→ 折叠后应通过。
    const realExpected = "产品偏数据处理、模型推理或检索增强生成流程，就选 Python。";
    const realTranscript = "產品偏數據處理、模型推理或減索增強生成流程，就選拍色";
    expect(normalizePronunciationEquivalence(realTranscript)).toContain("派森");
  });

  it("strips G2P annotation markup and folds Axion misreads (segment-6 regression)", () => {
    // 真实回归：段 6「一、Axion 1.0：流程变简单了，难的还是数据。」只有 26 字，
    // CPU 档把 "Axion" 确定性读成 "Action"/"E-action"，ASR 听成 D-Action/Eaction/AXIE…，
    // sim 0.762/0.762/0.810 < 0.82。短分段下 G2P 标注的拉丁字母+数字会污染归一化文本，
    // 必须先剥离标注再折叠近音写法。
    const expected = "一、<阿|a1><克|ke4><西|xi1><恩|en1> 1.0：流程变简单了，难的还是数据。";
    // 剥离标注后归一化应得到干净的「阿克西恩」token，不残留 a1/ke4/xi1/en1 字母数字。
    expect(normalizePronunciationEquivalence(expected)).toBe("一阿克西恩10流程变简单了难的还是数据");
    // 6 个真实 ASR 转写变体全部应通过阈值且无长连续乱码。
    for (const transcript of [
      "D-Action 1.0流程便简单了 难得还是数据",
      "1Action1.0流程变简单了难的还是数据",
      "以Action 1.0流程变简单了难的还是数据",
      "Eaction 1.0流程变简单了,难得还是数据。",
      "AXIE 1.0流程变简单了难的还是数据",
      "阿克西恩 1.0流程变简单了难的还是数据",
    ]) {
      const sim = textSimilarity(expected, transcript);
      expect(sim, `transcript=${transcript}`).toBeGreaterThanOrEqual(0.82);
      const alignment = analyzeTextAlignment(expected, transcript);
      expect(alignment.longestMismatch?.length ?? 0, `transcript=${transcript}`).toBeLessThan(8);
    }
  });

  it("folds the 全不全 reduplication ASR drift without touching 不全 (RAG regression)", () => {
    // 真实回归：20261124-RAG 12 字分段「另一件是标签贴得全不全。」被 mlx_whisper
    // 确定性听成「另一件是标签贴的全部权。」（quán bu quán 轻声不 → quánbùquán），
    // sim 0.727 三次重试全挂（same=3）。折叠 3 字叠词整体后应通过。
    const expected = "另一件是标签贴得全不全。";
    const transcript = "另一件是标签贴的全部权。";
    expect(textSimilarity(expected, transcript)).toBeGreaterThanOrEqual(0.82);
    const alignment = analyzeTextAlignment(expected, transcript);
    expect(alignment.longestMismatch?.length ?? 0).toBeLessThan(8);
    // 孤立变体也应等价。
    expect(textSimilarity("全不全都可以。", "全部权都可以。")).toBe(1);
    // 误伤防护：单独的「不全」不折叠（「不全对」≠「不对」），「全部权」自身不受影响。
    expect(normalizePronunciationEquivalence("这个方案不全对")).not.toBe(
      normalizePronunciationEquivalence("这个方案不对"),
    );
    expect(textSimilarity("全部权利归用户所有", "全部权利归用户所有")).toBe(1);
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
