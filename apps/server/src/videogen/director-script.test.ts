import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { LlmChatResult } from "@openreel/plugin-sdk";
import { PromptDirectorService } from "./prompt-director.service";
import { ScriptService } from "./script.service";
import type { GenerationJobsService } from "../jobs/generation-jobs.service";
import type { OpencodeClient } from "../llm/opencode.client";

function fakeClient(content: string): OpencodeClient {
  return {
    complete: async (): Promise<LlmChatResult> => ({
      content,
      toolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  } as unknown as OpencodeClient;
}

const BASE_PLAN = {
  options: { title: "原计划", aspectRatio: "16:9", fps: 24, resolution: 720 },
  continuityBible: "冷调真实海边",
  scenes: [
    { index: 0, narration: "第一天", durationSec: 5, visualPrompt: "海边日出", motion: "zoom-in" },
    { index: 1, narration: "第二天", durationSec: 5, visualPrompt: "海边日落", motion: "pan-left" },
  ],
  estimatedDurationSec: 10,
};

describe("PromptDirectorService", () => {
  const original = { ...process.env };
  beforeEach(() => {
    delete process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_FALLBACK_API_KEY;
  });
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });

  it("fills prompt packs deterministically when the LLM is offline", async () => {
    const service = new PromptDirectorService(fakeClient(""));
    const result = await service.direct(BASE_PLAN as never);
    expect(result.scenes[0].promptPack?.image).toContain("海边日出");
    expect(result.scenes[0].promptPack?.negative).toContain("cartoon");
  });

  it("merges LLM character bibles and per-shot prompts", async () => {
    process.env.OPENCODE_API_KEY = "test";
    const payload = JSON.stringify({
      characters: [{ id: "old-man", name: "老人", appearance: "白发老人，灰布衣", seed: 77 }],
      scenes: [
        { index: 0, characters: ["old-man"], imagePrompt: "清晨老人独自站在海边", videoPrompt: "缓慢推近，海风吹动衣摆", negativePrompt: "blur" },
        { index: 1, characters: ["old-man"], imagePrompt: "黄昏老人背对镜头" },
      ],
    });
    const service = new PromptDirectorService(fakeClient(`\`\`\`json\n${payload}\n\`\`\``));
    const result = await service.direct(BASE_PLAN as never);
    expect(result.characters?.[0].appearance).toBe("白发老人，灰布衣");
    expect(result.characters?.[0].anchorPrompt).toContain("Character reference portrait");
    expect(result.scenes[0].characters).toEqual(["old-man"]);
    expect(result.scenes[0].promptPack?.image).toContain("清晨老人独自站在海边");
    expect(result.scenes[0].promptPack?.image).toContain("白发老人，灰布衣");
    expect(result.scenes[0].promptPack?.negative).toContain("blur");
    expect(result.scenes[0].promptPack?.seed).toBe(77);
  });

  it("directs every scene across batches instead of capping the shot list", async () => {
    process.env.OPENCODE_API_KEY = "test";
    const batchSizes: number[] = [];
    const client = {
      complete: async (req: { messages: Array<{ role: string; content: string }> }) => {
        const user = JSON.parse(
          req.messages.find((message) => message.role === "user")?.content ?? "{}",
        ) as { scenes?: Array<{ index: number }> };
        const scenes = Array.isArray(user.scenes) ? user.scenes : [];
        batchSizes.push(scenes.length);
        return {
          content: JSON.stringify({
            characters: [],
            scenes: scenes.map((scene) => ({
              index: scene.index,
              imagePrompt: `directed-${scene.index}`,
              videoPrompt: `motion-${scene.index}`,
            })),
          }),
          toolCalls: [],
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      },
    } as unknown as OpencodeClient;
    const service = new PromptDirectorService(client);
    const many = {
      options: { title: "Batch", aspectRatio: "16:9", fps: 24, resolution: 720 },
      continuityBible: "batch continuity",
      scenes: Array.from({ length: 15 }, (_, index) => ({
        index,
        narration: `n${index}`,
        durationSec: 5,
        visualPrompt: `v${index}`,
        motion: "zoom-in",
      })),
      estimatedDurationSec: 75,
    } as never;
    const result = await service.direct(many);
    expect(batchSizes).toEqual([12, 3]);
    expect(result.scenes).toHaveLength(15);
    expect(result.scenes[14].promptPack?.image).toContain("directed-14");
    expect(result.scenes[14].promptPack?.video).toContain("motion-14");
  });
});

describe("ScriptService", () => {
  const fakeJobs = (): GenerationJobsService => {
    const rows = new Map<string, Record<string, unknown>>();
    return {
      create: (kind: string, input: unknown, options: Record<string, unknown> = {}) => {
        const job = {
          id: "job-1",
          kind,
          status: "queued",
          progress: 0,
          input,
          createdAt: "now",
          updatedAt: "now",
          ...options,
        };
        rows.set(job.id, job);
        return job;
      },
      get: (id: string) => rows.get(id),
      update: (id: string, patch: Record<string, unknown>) => {
        const next = { ...(rows.get(id) ?? {}), ...patch };
        rows.set(id, next);
        return next;
      },
      listRecoverable: () => [],
    } as unknown as GenerationJobsService;
  };
  const original = { ...process.env };
  beforeEach(() => {
    delete process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_FALLBACK_API_KEY;
  });
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });

  it("adapts an article with a deterministic offline screenplay", async () => {
    const director = new PromptDirectorService(fakeClient(""));
    const service = new ScriptService(fakeClient(""), director, fakeJobs());
    const article = "清晨，老人推开灯塔的铁门。海风很冷。\n傍晚，他点亮了灯。\n船只安全靠岸。";
    const result = await service.adaptArticle({ article, title: "灯塔守望", sceneCount: 3 });
    expect(result.script.title).toBe("灯塔守望");
    expect(result.script.scenes.length).toBeGreaterThan(0);
    expect(result.plan.scenes.every((scene) => Boolean(scene.promptPack))).toBe(true);
    expect(result.plan.scenes[0].promptPack?.image).toContain("Photorealistic cinematic film still");
  });

  it("converts an LLM screenplay into a validated, directed plan", async () => {
    process.env.OPENCODE_API_KEY = "test";
    const payload = JSON.stringify({
      title: "AI 改编短片",
      logline: "一个守塔人的一天",
      synopsis: "从清晨到黄昏的守望",
      options: { title: "AI 改编短片", aspectRatio: "16:9", fps: 24, resolution: 720 },
      continuityBible: "冷青色海边，35mm 镜头",
      characters: [{ id: "keeper", name: "守塔人", appearance: "灰白短发的老年男性，深蓝工装", seed: 5 }],
      scenes: [
        { index: 0, narration: "他推开门", durationSec: 6, visualPrompt: "灯塔入口，清晨", motion: "zoom-in", characters: ["keeper"] },
        { index: 1, narration: "灯亮了", durationSec: 6, visualPrompt: "灯塔顶层，黄昏", motion: "pan-left", characters: ["keeper"] },
      ],
      estimatedDurationSec: 12,
    });
    const director = new PromptDirectorService(fakeClient("{}"));
    const service = new ScriptService(fakeClient(payload), director, fakeJobs());
    const result = await service.adaptArticle({ article: "灯塔守塔人的故事。他推开门。灯亮了。", sceneCount: 2 });
    expect(result.script.title).toBe("AI 改编短片");
    expect(result.script.characters[0].name).toBe("守塔人");
    expect(result.plan.scenes[0].characters).toEqual(["keeper"]);
    expect(result.plan.scenes[0].promptPack?.image).toContain("深蓝工装");
  });

  it("adapts a long article in ordered sections with no 12-shot cap", async () => {
    process.env.OPENCODE_API_KEY = "test";
    const sectionCalls: number[] = [];
    const client = {
      complete: async (req: { messages: Array<{ role: string; content: string }> }) => {
        const system = req.messages.find((message) => message.role === "system")?.content ?? "";
        if (system.includes("提示词导演")) {
          return { content: "{}", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
        }
        const userMessage = req.messages.find((message) => message.role === "user")?.content ?? "{}";
        const payload = JSON.parse(userMessage) as { sectionIndex?: number };
        const sectionIndex = Number(payload.sectionIndex) || 1;
        sectionCalls.push(sectionIndex);
        const scenes = Array.from({ length: 10 }, (_, index) => ({
          index,
          narration: `第${sectionIndex}段-${index}`,
          durationSec: 5,
          visualPrompt: `第${sectionIndex}段画面-${index}`,
          motion: "zoom-in",
          characters: ["hero"],
        }));
        return {
          content: JSON.stringify({
            title: "长文影片",
            logline: "长文改编",
            synopsis: "按段推进",
            options: { title: "长文影片", aspectRatio: "16:9", fps: 24, resolution: 720 },
            characters: sectionIndex === 1
              ? [{ id: "hero", name: "主角", appearance: "黑色外套", seed: 1 }]
              : [],
            scenes,
          }),
          toolCalls: [],
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      },
    } as unknown as OpencodeClient;
    const service = new ScriptService(client, new PromptDirectorService(client), fakeJobs());
    const article = Array.from({ length: 20 }, (_, index) =>
      `第${index}段：${"正文".repeat(150)}`,
    ).join("\n\n");
    const result = await service.adaptArticle({ article });
    expect(sectionCalls.length).toBeGreaterThan(1);
    expect(result.plan.scenes).toHaveLength(sectionCalls.length * 10);
    expect(result.plan.scenes.length).toBeGreaterThan(12);
    expect(result.plan.scenes[0].narration).toBe("第1段-0");
    expect(result.plan.scenes[10].narration).toBe("第2段-0");
    expect(result.plan.scenes.map((scene) => scene.index)).toEqual(
      result.plan.scenes.map((_, index) => index),
    );
  });
});
