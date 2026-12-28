import { describe, expect, it } from "vitest";
import { splitForReviewedTts } from "./ReviewedTtsSegments";

describe("splitForReviewedTts", () => {
  it("preserves authored paragraph order and text while splitting paragraphs", () => {
    const text = "第一段第一句。第一段第二句！\n\n第二段内容。";
    expect(splitForReviewedTts(text)).toEqual([
      "第一段第一句。第一段第二句！",
      "第二段内容。",
    ]);
  });

  it("splits long narration into takes no longer than 280 characters", () => {
    const parts = splitForReviewedTts(`${"甲".repeat(200)}。${"乙".repeat(200)}。`);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => [...part].length <= 280)).toBe(true);
    expect(parts.join("")).toBe(`${"甲".repeat(200)}。${"乙".repeat(200)}。`);
  });

  it("keeps every non-empty script character in order", () => {
    const text = "开头。\n\n结尾！";
    expect(splitForReviewedTts(text).join("")).toBe("开头。结尾！");
  });
});
