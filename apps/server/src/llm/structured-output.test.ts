import { describe, expect, it, vi } from "vitest";
import { completeStructuredJson, extractJsonCandidate } from "./structured-output";

const request = (overrides: Record<string, unknown> = {}): any => ({
  messages: [{ role: "user", content: "plan" }],
  validate: (raw: unknown) => {
    const value = raw as { scenes?: unknown[] };
    if (!Array.isArray(value.scenes) || !value.scenes.length) throw new Error("缺少 scenes");
    return value;
  },
  ...overrides,
});

describe("extractJsonCandidate", () => {
  it("accepts a fenced block, bare JSON and prose around an object", () => {
    expect(extractJsonCandidate('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonCandidate('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonCandidate('好的，这是结果：{"a":1}，请查收')).toEqual({ a: 1 });
  });

  it("throws when there is no JSON at all", () => {
    expect(() => extractJsonCandidate("没有 JSON")).toThrow(/没有可解析的 JSON/);
  });
});

describe("completeStructuredJson", () => {
  it("returns the validated value on the first attempt", async () => {
    const client = { complete: vi.fn(async () => ({ content: '{"scenes":[{"narration":"a"}]}' })) };
    const result = await completeStructuredJson<{ scenes: Array<{ narration: string }> }>(client as never, request());
    expect(result).toMatchObject({ attempts: 1, repaired: false, fallbackUsed: false });
    expect(result.value.scenes).toHaveLength(1);
    expect(client.complete).toHaveBeenCalledTimes(1);
  });

  it("repairs once with the validation error fed back", async () => {
    const client = {
      complete: vi
        .fn()
        .mockResolvedValueOnce({ content: '{"scenes":[]}' })
        .mockResolvedValueOnce({ content: '{"scenes":[{"narration":"fixed"}]}' }),
    };
    const onRepair = vi.fn();
    const result = await completeStructuredJson(client as never, request({ onRepair }));
    expect(result).toMatchObject({ attempts: 2, repaired: true, fallbackUsed: false });
    expect(onRepair).toHaveBeenCalledWith("缺少 scenes", 1);
    const secondCall = client.complete.mock.calls[1][0] as { messages: Array<{ role: string; content: string }> };
    expect(secondCall.messages.at(-2)).toMatchObject({ role: "assistant", content: '{"scenes":[]}' });
    expect(secondCall.messages.at(-1)?.content).toContain("缺少 scenes");
    expect(secondCall.messages.at(-1)?.content).toContain("只输出严格 JSON");
  });

  it("uses the deterministic fallback after exhausting repairs", async () => {
    const client = { complete: vi.fn(async () => ({ content: "不是 JSON" })) };
    const fallback = vi.fn(() => ({ scenes: [{ narration: "template" }] }));
    const result = await completeStructuredJson<{ scenes: Array<{ narration: string }> }>(client as never, request({ fallback }));
    expect(result).toMatchObject({ fallbackUsed: true, repaired: true });
    expect(result.value.scenes[0].narration).toBe("template");
    expect(client.complete).toHaveBeenCalledTimes(2);
  });

  it("throws when there is no fallback", async () => {
    const client = { complete: vi.fn(async () => ({ content: "不是 JSON" })) };
    await expect(completeStructuredJson(client as never, request())).rejects.toThrow(/失败（已修复重试 1 次）/);
  });

  it("honors a custom extractor", async () => {
    const client = { complete: vi.fn(async () => ({ content: "salvaged" })) };
    const result = await completeStructuredJson(
      client as never,
      request({
        extract: (content: string) => ({ scenes: [{ narration: content }] }),
      }),
    );
    expect(result.raw).toEqual({ scenes: [{ narration: "salvaged" }] });
  });
});
