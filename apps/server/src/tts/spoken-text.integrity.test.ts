import { describe, expect, it } from "vitest";
import { ensureTerminalPunctuationForSpeech, toSpokenNarration, validateSpokenTextIntegrity } from "./spoken-text";

describe("text integrity helpers", () => {
  it("flags missing terminal punctuation / truncation", () => {
    expect(validateSpokenTextIntegrity("这是一个完整句子。")).toEqual([]);
    expect(validateSpokenTextIntegrity("阻塞等败").some((i) => i.code === "missing_terminal_punct")).toBe(true);
    expect(validateSpokenTextIntegrity("系统会出现卡顿、阻塞等").some((i) => i.code === "dangling_ending")).toBe(true);
    expect(validateSpokenTextIntegrity("第一步：").some((i) => i.code === "suspicious_short_tail")).toBe(true);
  });

  it("ensures terminal punctuation for speech without duplicating", () => {
    expect(ensureTerminalPunctuationForSpeech("你好")).toBe("你好。");
    expect(ensureTerminalPunctuationForSpeech("你好。")).toBe("你好。");
    expect(ensureTerminalPunctuationForSpeech("真的吗？")).toBe("真的吗？");
  });

  it("normalizes mixed-language spacing for clearer TTS tokenization", () => {
    const out = toSpokenNarration("支持OpenReel2026导出并且兼容4K格式");
    expect(out).toContain("OpenReel2026");
    expect(out).toContain("4K");
    // Should not collapse into broken text; punctuation is ensured.
    expect(out.endsWith("。")).toBe(true);
  });
});
