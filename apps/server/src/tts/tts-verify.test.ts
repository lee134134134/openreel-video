import { describe, expect, it } from "vitest";
import { normalizeForCompare, textSimilarity } from "./tts-verify";

describe("normalizeForCompare", () => {
  it("keeps chinese/letters/numbers and strips punctuation/space", () => {
    expect(normalizeForCompare("你好，世界！ Hello 123.")).toBe("你好世界hello123");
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
  it("returns low score for unrelated text", () => {
    const sim = textSimilarity("这是通过服务端接口合成的测试。", "今天天气非常好我们去公园散步吧");
    expect(sim).toBeLessThan(0.3);
  });
});
