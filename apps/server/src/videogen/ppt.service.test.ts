import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpencodeClient } from "../llm/opencode.client";
import type { LlmChatResult } from "@openreel/plugin-sdk";
import {
  PptService,
  buildDeterministicPptDeck,
  buildPptPlan,
} from "./ppt.service";

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ["OPENCODE_API_KEY", "OPENCODE_FALLBACK_API_KEY"]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeClient(content: string, withCredentials = false): OpencodeClient {
  return {
    ...(withCredentials
      ? { config: { apiKey: "test-key", baseUrl: "https://opencode.ai/inference/openai/v1" } }
      : {}),
    complete: async (): Promise<LlmChatResult> => ({
      content,
      toolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  } as unknown as OpencodeClient;
}

const MARKDOWN = `# AI 视频工作流

用一篇文档完成口播稿与分镜。

## 第一步：准备文档

- 上传 MD 文件
- 确认目标时长
- 选择音色

## 第二步：生成成片

- 生成口播稿
- 锁定角色一致性
- 渲染成片
`;

describe("PptService", () => {
  it("splits markdown into slides and maps every slide to a narration scene", () => {
    const deck = buildDeterministicPptDeck({ markdown: MARKDOWN, title: "演示" });
    expect(deck.title).toBe("演示");
    expect(deck.slides.length).toBeGreaterThanOrEqual(3);
    expect(deck.slides[0].layout).toBe("cover");
    expect(deck.slides[deck.slides.length - 1].layout).toBe("closing");
    expect(deck.slides.every((slide) => slide.bullets.length > 0)).toBe(true);
    expect(deck.slides.every((slide) => slide.narration.length > 0)).toBe(true);
    expect(deck.slides.every((slide) => slide.durationSec >= 2)).toBe(true);

    const plan = buildPptPlan(deck, { markdown: MARKDOWN, voiceId: "女声1" });
    expect(plan.scenes).toHaveLength(deck.slides.length);
    expect(plan.options.ttsVoiceId).toBe("女声1");
    expect(plan.scenes.every((scene) => scene.requiresVideo === false)).toBe(true);
    expect(plan.scenes.every((scene) => scene.slide?.title)).toBe(true);
    expect(plan.scenes[0].slide?.bullets.length).toBeGreaterThan(0);
    expect(plan.estimatedDurationSec).toBeGreaterThan(0);
  });

  it("normalizes the presenter overlay and drops invalid corners", () => {
    const deck = buildDeterministicPptDeck({ markdown: MARKDOWN });
    const withPresenter = buildPptPlan(deck, {
      markdown: MARKDOWN,
      presenter: { position: "left-top", faceImage: "/api/files/uploads/face.png", label: "主播" },
    });
    expect(withPresenter.options.presenter).toEqual({
      position: "left-top",
      faceImage: "/api/files/uploads/face.png",
      label: "主播",
    });

    const withoutPresenter = buildPptPlan(deck, { markdown: MARKDOWN });
    expect(withoutPresenter.options.presenter).toBeUndefined();

    const invalid = buildPptPlan(deck, {
      markdown: MARKDOWN,
      presenter: { position: "center" as never },
    });
    expect(invalid.options.presenter).toBeUndefined();
  });

  it("returns a deterministic deck when no opencode credentials are configured", async () => {
    const service = new PptService(fakeClient(""));
    const result = await service.generate({ markdown: MARKDOWN, aspectRatio: "9:16" });
    expect(result.warning).toBeUndefined();
    expect(result.deck.aspectRatio).toBe("9:16");
    expect(result.plan.options.aspectRatio).toBe("9:16");
    expect(result.plan.scenes.length).toBe(result.deck.slides.length);
  });

  it("normalizes LLM slide JSON and falls back to deterministic slides on bad output", async () => {
    const llm = fakeClient(
      JSON.stringify({
        title: "AI 视频",
        slides: [
          { title: "开场钩子", bullets: ["一条视频"], layout: "cover", narration: "今天用一个文档做一条视频。" },
          { title: "关键步骤", bullets: ["上传", "生成", "渲染", "多余"], layout: "bogus", narration: "三步完成。" },
          { title: "收尾", bullets: ["现在就试"], layout: "closing", narration: "现在开始试试看。" },
        ],
      }),
      true,
    );
    const good = await new PptService(llm).generate({ markdown: MARKDOWN });
    expect(good.deck.title).toBe("AI 视频");
    expect(good.deck.slides).toHaveLength(3);
    expect(good.deck.slides[1].layout).toBe("bullets");
    expect(good.deck.slides[1].bullets).toHaveLength(4);
    expect(good.plan.scenes[0].narration).toContain("文档");

    const bad = await new PptService(fakeClient("not json", true)).generate({ markdown: MARKDOWN });
    expect(bad.warning).toMatch(/LLM 拆页失败/);
    expect(bad.deck.slides.length).toBeGreaterThan(0);
    expect(bad.plan.scenes.length).toBe(bad.deck.slides.length);
  });
});
