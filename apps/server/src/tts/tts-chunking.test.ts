import { describe, expect, it } from "vitest";
import { chunkCacheKey, splitTtsChunks } from "./tts-chunking";

const stripped = (value: string): string => value.replace(/\s+/g, "");

describe("splitTtsChunks", () => {
  it("returns no chunks for empty input", () => {
    expect(splitTtsChunks("")).toEqual([]);
    expect(splitTtsChunks("   \n  ")).toEqual([]);
  });

  it("keeps short text in one chunk", () => {
    expect(splitTtsChunks("今天天气不错。")).toEqual(["今天天气不错。"]);
  });

  it("respects the maximum length and preserves every character", () => {
    const text = "第一句话讲清楚背景。第二句话补充细节，第三句话给出结论！第四句话提醒注意事项？第五句继续展开内容，第六句收尾。".repeat(8);
    const chunks = splitTtsChunks(text, { maxChars: 80 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(80);
    expect(stripped(chunks.join(""))).toBe(stripped(text));
  });

  it("never splits a latin word or number", () => {
    const text = "OpenReel2026 是视频编辑器，支持 4K 导出。".repeat(12);
    const chunks = splitTtsChunks(text, { maxChars: 60 });
    for (let index = 0; index < chunks.length - 1; index += 1) {
      const left = chunks[index].slice(-1);
      const right = chunks[index + 1][0];
      expect(/[A-Za-z0-9]/.test(left) && /[A-Za-z0-9]/.test(right)).toBe(false);
    }
  });

  it("prefers sentence punctuation for the boundary", () => {
    const text = "这是第一句。这是第二句。这是第三句。".repeat(6);
    const chunks = splitTtsChunks(text, { maxChars: 40 });
    for (const chunk of chunks.slice(0, -1)) {
      expect(/[。！？!?…；;，,、：:]$/.test(chunk)).toBe(true);
    }
  });

  it("folds a tiny trailing fragment into the previous chunk", () => {
    const text = `${"这是一段足够长的内容。".repeat(9)}尾巴`;
    const chunks = splitTtsChunks(text, { maxChars: 100, minChars: 40 });
    expect(chunks[chunks.length - 1].length).toBeGreaterThanOrEqual(40);
  });
});

describe("chunkCacheKey", () => {
  it("changes with the chunk and the synthesis options", () => {
    const options = { voiceId: "default", speed: 1 };
    expect(chunkCacheKey("你好", options)).toBe(chunkCacheKey("你好", options));
    expect(chunkCacheKey("你好", options)).not.toBe(chunkCacheKey("再见", options));
    expect(chunkCacheKey("你好", options)).not.toBe(chunkCacheKey("你好", { ...options, speed: 0.9 }));
  });
});
