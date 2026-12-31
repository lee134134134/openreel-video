import { describe, expect, it } from "vitest";
import {
  buildOralizeMessages,
  cleanMarkdownForSpeech,
  mergeOralScript,
  normalizeMinChars,
  oralizeSectionMaxChars,
  sectionTargets,
  splitMarkdownSections,
  splitScriptSlices,
  spokenCharCount,
  trimScriptTo,
  DEFAULT_MIN_ORAL_CHARS,
} from "./oralize";

describe("cleanMarkdownForSpeech", () => {
  it("drops code fences, images and table rows but keeps link text", () => {
    const md = [
      "# 标题",
      "```ts",
      "const x = 1;",
      "```",
      "![图](https://a.png)",
      "见 [文档](https://example.com)。",
      "| a | b |",
    ].join("\n");
    const cleaned = cleanMarkdownForSpeech(md);
    expect(cleaned).not.toContain("const x");
    expect(cleaned).not.toContain("https://a.png");
    expect(cleaned).toContain("见 文档。");
    expect(cleaned).not.toContain("| a | b |");
  });
});

describe("buildOralizeMessages", () => {
  it("appends active skill prompts to the system message", () => {
    const messages = buildOralizeMessages({
      section: "原文",
      index: 0,
      total: 1,
      targetChars: 800,
      skills: [{ id: "custom-1", prompt: "必须使用短句。" }],
    });
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("必须使用短句。");
  });

  it("keeps the base prompt when no skills are active", () => {
    const messages = buildOralizeMessages({ section: "原文", index: 0, total: 1, targetChars: 800 });
    expect(messages[0].content).toContain("口播稿编剧");
  });
});

describe("oralizeSectionMaxChars", () => {
  it("splits a small document finer for a long target, keeping normal targets coarse", () => {
    const md = Array.from({ length: 30 }, () => "这是一段用于测试长口播切分的正文内容，包含足够多的字符。".repeat(2)).join("\n\n");
    const longLimit = oralizeSectionMaxChars(md, 25_000, 2_400);
    const shortLimit = oralizeSectionMaxChars(md, 2_200, 2_400);
    expect(longLimit).toBeLessThan(400);
    expect(shortLimit).toBeGreaterThan(longLimit);
  });
});

describe("splitMarkdownSections", () => {
  it("returns ordered non-empty sections within the limit", () => {
    const paragraph = "这是一段用于测试的正文内容，包含足够多的字符来触发切分逻辑。".repeat(12);
    const md = Array.from({ length: 4 }, (_, index) => `## 第${index + 1}节\n\n${paragraph}`).join("\n\n");
    const sections = splitMarkdownSections(md, 500);
    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(section.length).toBeLessThanOrEqual(500);
      expect(section.trim()).toBe(section);
    }
    expect(sections.join("")).toContain("第1节");
    expect(sections.join("")).toContain("第4节");
  });

  it("returns nothing for an empty document", () => {
    expect(splitMarkdownSections("   ")).toEqual([]);
  });
});

describe("mergeOralScript", () => {
  it("trims, drops blanks and separates paragraphs", () => {
    expect(mergeOralScript(["  第一段。 ", "", "第二段。\r\n"])).toBe("第一段。\n\n第二段。");
  });

  it("removes markdown headings leaked by the model", () => {
    expect(mergeOralScript(["## 标题\n正文"])).toBe("标题\n正文");
  });
});

describe("spokenCharCount", () => {
  it("does not count whitespace", () => {
    expect(spokenCharCount(" 你 好 \n 世界 ")).toBe(4);
    expect(spokenCharCount("")).toBe(0);
  });
});

describe("normalizeMinChars", () => {
  it("defaults and clamps", () => {
    expect(normalizeMinChars(undefined)).toBe(DEFAULT_MIN_ORAL_CHARS);
    expect(normalizeMinChars(10)).toBe(1_000);
    expect(normalizeMinChars(999_999)).toBe(60_000);
    expect(normalizeMinChars("18000")).toBe(18_000);
  });
});

describe("sectionTargets", () => {
  it("distributes the minimum by source length with a floor", () => {
    const targets = sectionTargets([100, 300, 1_600], 15_000);
    expect(targets).toHaveLength(3);
    expect(targets[0]).toBeGreaterThanOrEqual(700);
    expect(targets[2]).toBeGreaterThan(targets[1]);
    expect(targets[1]).toBeGreaterThan(targets[0]);
  });
});

describe("trimScriptTo", () => {
  it("keeps a script that is already short enough", () => {
    expect(trimScriptTo("短稿。", 100)).toBe("短稿。");
  });

  it("cuts at a sentence boundary instead of mid-sentence", () => {
    const script = `${"第一句完整的话。".repeat(10)}最后半句不该被留`;
    const trimmed = trimScriptTo(script, 60);
    expect(trimmed.length).toBeLessThanOrEqual(60);
    expect(trimmed.endsWith("。")).toBe(true);
  });

  it("keeps the full article when a cap would cut a list mid-structure", () => {
    const script = [
      "第一段开头，讲清楚背景和变化。".repeat(6),
      "这里有四个问题。第一，方向由谁定义？第二，过程能否观察？第三，错误能否回滚？第四，后果由谁负责？",
    ].join("\n\n");
    const trimmed = trimScriptTo(script, 120, { minChars: 100 });
    expect(trimmed).toBe(script);
  });

  it("trims at a paragraph boundary when it preserves the minimum length", () => {
    const script = ["第一段内容足够长，可以独立成篇。".repeat(5), "第二段继续补充，但整篇过长需要裁掉。".repeat(5)].join("\n\n");
    const trimmed = trimScriptTo(script, 100, { minChars: 60 });
    expect(trimmed.endsWith("。")).toBe(true);
    expect(trimmed.length).toBeLessThanOrEqual(100);
    expect(trimmed).not.toContain("第二段");
  });
});

describe("splitScriptSlices", () => {
  it("splits long scripts within the limit without losing content", () => {
    const script = Array.from({ length: 20 }, (_, index) => `第${index}段口播内容，讲清楚一个要点。`).join("\n\n");
    const slices = splitScriptSlices(script, 120);
    expect(slices.length).toBeGreaterThan(1);
    for (const slice of slices) expect(slice.length).toBeLessThanOrEqual(120);
    expect(slices.join("").replace(/\s+/g, "")).toBe(script.replace(/\s+/g, ""));
  });
});
