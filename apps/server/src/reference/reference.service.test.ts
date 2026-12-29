import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { ReferenceService } from "./reference.service";

let db: DatabaseService | undefined;
const savedEnv: Record<string, string | undefined> = {};

function setup(client: unknown = {}, videogenOverride?: Record<string, unknown>): ReferenceService {
  db = createTestDatabase();
  const videogen = videogenOverride ?? {
    create: vi.fn(async () => ({ id: "job-1" })),
    start: vi.fn(async () => undefined),
    get: vi.fn(async () => ({ id: "job-1", state: "queued" })),
  };
  const settings = { settings: { dataDir: "/tmp/openreel-test", ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } };
  const director = {
    direct: vi.fn(async (plan: unknown) => plan),
  };
  const planAudit = {
    audit: vi.fn(async () => ({ ok: true, score: 100, mode: "rules", summary: "ok", scenes: [] })),
  };
  return new ReferenceService(db, client as never, videogen as never, settings as never, director as never, planAudit as never);
}

beforeEach(() => {
  for (const key of ["OPENCODE_API_KEY", "OPENCODE_FALLBACK_API_KEY"]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await db?.onModuleDestroy();
  db = undefined;
});

describe("ReferenceService", () => {
  it("stores a deterministic analysis when no LLM is configured, and searches it", async () => {
    const service = setup();
    const analysis = await service.analyze({
      title: "三分钟讲清复盘",
      text: "开场先给结果。第一段讲节奏。第二段讲运镜。最后给出行动号召。",
      tags: ["口播", "节奏"],
    });
    expect(analysis.id).toBeTruthy();
    expect(analysis.rhythm.length).toBeGreaterThan(0);
    expect(analysis.sourceKind).toBe("text");
    expect(analysis.tags).toEqual(expect.arrayContaining(["口播", "节奏"]));

    expect((await service.list("复盘")).map((item) => item.id)).toContain(analysis.id);
    expect(await service.list("不存在的关键词")).toHaveLength(0);
    expect((await service.get(analysis.id))?.title).toBe("三分钟讲清复盘");
    expect(await service.remove(analysis.id)).toBe(true);
    expect(await service.get(analysis.id)).toBeNull();
  });

  it("scopes new analyses and remix jobs to a project without hiding legacy global records", async () => {
    const videogen = {
      create: vi.fn(async () => ({ id: "job-1" })),
      start: vi.fn(async () => undefined),
      get: vi.fn(async () => ({ id: "job-1", state: "queued" })),
    };
    const service = setup({}, videogen);
    const projectOne = await service.analyze({
      projectId: "project-one",
      title: "项目一参考",
      text: "第一句。第二句。第三句。",
    });
    const projectTwo = await service.analyze({
      projectId: "project-two",
      title: "项目二参考",
      text: "另一段。再一段。最后一段。",
    });
    const legacy = await service.analyze({
      title: "旧全局参考",
      text: "旧内容。下一句。收尾。",
    });

    expect(projectOne.projectId).toBe("project-one");
    expect(projectTwo.projectId).toBe("project-two");
    const projectOneItems = (await service.list(undefined, "project-one")).map((item) => item.id);
    expect(projectOneItems).toEqual(expect.arrayContaining([legacy.id, projectOne.id]));
    expect(projectOneItems).toHaveLength(2);
    await expect(service.remixPlan({
      projectId: "project-one",
      analysisId: projectTwo.id,
      topic: "不能跨项目复刻",
    })).rejects.toThrow(/不属于当前项目/);
    await expect(service.remove(projectTwo.id, "project-one")).resolves.toBe(false);

    const { job } = await service.remixJob({
      projectId: "project-one",
      analysisId: projectOne.id,
      topic: "项目内新主题",
    });
    expect(job).toMatchObject({ id: "job-1" });
    expect(videogen.create).toHaveBeenCalledWith(expect.any(Object), undefined, "project-one");
  });

  it("normalizes and persists the LLM rhythm skeleton", async () => {
    const client = {
      config: { apiKey: "test", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn(async () => ({
        content: JSON.stringify({
          title: "爆款参考",
          summary: "先钩子后反转",
          hook: "你还在这样做吗？",
          pacing: "fast",
          rhythm: [
            { startSec: 0, durationSec: 2, role: "hook", beat: "反常识提问", camera: "快速推近", tension: 0.9 },
            { startSec: 2, durationSec: 5, role: "build", beat: "给出证据", camera: "卡片上滑", tension: 0.6 },
            { startSec: 7, durationSec: 3, role: "cta", beat: "收束号召", tension: 1 },
          ],
          cameraMoves: [{ atSec: 0, move: "快速推近", purpose: "抓注意力" }],
          retentionTricks: ["开场反常识"],
          tags: ["知识"],
        }),
      })),
    };
    const service = setup(client);
    const analysis = await service.analyze({ title: "参考", text: "任意原文" });
    expect(analysis.rhythm).toHaveLength(3);
    expect(analysis.rhythm[0]).toMatchObject({ role: "hook", durationSec: 2, tension: 0.9 });
    expect(analysis.rhythm[2].startSec).toBe(7);
    expect(analysis.pacing).toBe("fast");
    expect(client.complete).toHaveBeenCalledTimes(1);
  });

  it("falls back to the deterministic skeleton when the LLM returns junk", async () => {
    const client = {
      config: { apiKey: "test", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn(async () => ({ content: "这不是 JSON" })),
    };
    const service = setup(client);
    const analysis = await service.analyze({ title: "坏输出", text: "第一句。第二句。第三句。" });
    expect(analysis.rhythm.length).toBeGreaterThan(0);
    expect(analysis.title).toBe("坏输出");
  });

  it("remixes a stored analysis into a validated VideogenPlan via the LLM", async () => {
    const client = {
      config: { apiKey: "test", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi
        .fn()
        .mockResolvedValueOnce({
          content: JSON.stringify({
            title: "参考",
            summary: "s",
            hook: "h",
            pacing: "medium",
            rhythm: [{ startSec: 0, durationSec: 3, role: "hook", beat: "开场", tension: 0.5 }],
            cameraMoves: [],
            retentionTricks: [],
            tags: [],
          }),
        })
        .mockResolvedValueOnce({
          content: JSON.stringify({
            options: { title: "新主题", aspectRatio: "9:16", fps: 30, resolution: 1080, language: "zh" },
            scenes: [
              { index: 0, narration: "开场", durationSec: 2.5, visualPrompt: "城市夜景，推近", motion: "zoom-in", beats: ["推进"] },
              { index: 1, narration: "展开", durationSec: 4, visualPrompt: "人物特写，自然光", motion: "pan-left" },
            ],
            continuityBible: "统一夜色",
          }),
        }),
    };
    const service = setup(client);
    const analysis = await service.analyze({ title: "参考", text: "原文" });
    const plan = await service.remixPlan({ analysisId: analysis.id, topic: "新主题", aspectRatio: "9:16" });
    expect(plan.options.aspectRatio).toBe("9:16");
    expect(plan.options.fps).toBe(30);
    expect(plan.scenes).toHaveLength(2);
    expect(plan.scenes[0].motion).toBe("zoom-in");
    expect(plan.scenes[1].requiresVideo).toBe(true);
    expect(plan.estimatedDurationSec).toBeCloseTo(6.5);
  });

  it("builds a deterministic remix plan without credentials and can queue a job", async () => {
    const service = setup();
    const analysis = await service.analyze({ title: "参考", text: "第一句。第二句。第三句。第四句。" });
    const plan = await service.remixPlan({ analysisId: analysis.id, topic: "新主题" });
    expect(plan.scenes.length).toBeGreaterThan(0);
    expect(plan.options.title).toContain("新主题");

    const { job } = await service.remixJob({ analysisId: analysis.id, topic: "新主题" });
    expect(job).toMatchObject({ id: "job-1" });
  });

  it("rejects remix for a missing analysis", async () => {
    const service = setup();
    await expect(service.remixPlan({ analysisId: "missing", topic: "x" })).rejects.toThrow(/不存在/);
  });

  it("runs PromptDirector and returns remix fidelity score (P0-4/P1-5)", async () => {
    db = createTestDatabase();
    const videogen = {
      create: vi.fn(async () => ({ id: "job-1" })),
      start: vi.fn(async () => undefined),
      get: vi.fn(async () => ({ id: "job-1", state: "queued" })),
    };
    const settings = { settings: { dataDir: "/tmp/openreel-test", ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } };
    const director = {
      direct: vi.fn(async (plan: any) => ({
        ...plan,
        scenes: (plan.scenes || []).map((s: any, i: number) => ({ ...s, promptPack: { image: `img-${i}`, video: `vid-${i}`, negative: "no", seed: 42 } })),
      })),
    };
    const planAudit = { audit: vi.fn(async () => ({ ok: true, score: 100, mode: "rules", summary: "ok", scenes: [] })) };
    const service = new ReferenceService(db, {} as never, videogen as never, settings as never, director as never, planAudit as never);
    const analysis = await service.analyze({ title: "参考", text: "第一句。第二句。第三句。第四句。" });
    const plan = await service.remixPlan({ analysisId: analysis.id, topic: "新主题" }) as any;
    expect(director.direct).toHaveBeenCalledTimes(1);
    expect(plan.scenes.length).toBeGreaterThan(0);
    expect(plan.scenes.every((s: any) => s.promptPack?.image)).toBe(true);
    expect(plan.fidelity).toBeTruthy();
    expect(typeof plan.fidelity.score).toBe("number");
    expect(plan.fidelity.score).toBeGreaterThanOrEqual(0);
    expect(plan.fidelity.score).toBeLessThanOrEqual(100);
  });
});
