import { afterEach, describe, expect, it } from "vitest";
import { clearSkillCatalogCache, loadSkillCatalog } from "./skill-loader";
import {
  detectRequestWorkflow,
  resolveSkillPromptText,
  resolveWorkflowSkillPrompt,
  resolveWorkflowSkills,
} from "./workflow-skills";
import { SkillsController } from "./skills.controller";

afterEach(() => {
  clearSkillCatalogCache();
});

describe("resolveWorkflowSkills", () => {
  it("loads the routed skills in order and appends user skills once", () => {
    const result = resolveWorkflowSkills({
      workflow: "video-script",
      skills: [
        { id: "custom-style", prompt: "只写短句。" },
        { id: "quality-gate" },
        { id: "ai-fde-hub-master" },
      ],
    });
    expect(result.skills.map((skill) => skill.id)).toEqual([
      "ai-fde-hub-master",
      "article-to-video-script",
      "quality-gate",
      "custom-style",
    ]);
    expect(result.loadedSkillIds).toEqual(result.skills.map((skill) => skill.id));
    expect(result.missingSkillIds).toEqual([]);
  });

  it("reports unknown skill ids without prompts instead of faking them", () => {
    const result = resolveWorkflowSkills({
      workflow: "tts",
      skills: [{ id: "missing-skill" }],
    });
    expect(result.missingSkillIds).toEqual(["missing-skill"]);
    expect(result.loadedSkillIds).not.toContain("missing-skill");
  });

  it("automatically adds technical-validation when the request mentions technical risk", () => {
    const technical = resolveWorkflowSkills({
      workflow: "video-script",
      text: "介绍 API 性能与本地部署成本",
    });
    expect(technical.skills.map((skill) => skill.id)).toContain("technical-validation");
    const plain = resolveWorkflowSkills({
      workflow: "video-script",
      text: "清晨海边的灯塔与归来的渔船",
    });
    expect(plain.skills.map((skill) => skill.id)).not.toContain("technical-validation");
  });
});

describe("resolveWorkflowSkillPrompt", () => {
  it("uses the loaded catalog prompt for routed skills and prefers custom prompts", () => {
    const catalog = loadSkillCatalog();
    const promptOf = (id: string): string =>
      catalog.skills.find((skill) => skill.id === id)?.prompt ?? "missing";
    const prompt = resolveWorkflowSkillPrompt({ workflow: "oral-presenter", text: "灯塔故事" });
    expect(prompt).toContain(promptOf("ai-fde-hub-master"));
    expect(prompt).toContain(promptOf("article-to-spoken-script"));
    expect(prompt).toContain(promptOf("article-to-video-script"));
    expect(prompt).toContain(promptOf("quality-gate"));
    expect(prompt).toContain("【工作流输入契约：");
    expect(prompt).toContain("【工作流输出/交付契约】");
    expect(resolveSkillPromptText([{ id: "quality-gate", prompt: "自定义门禁" }])).toBe("自定义门禁");
  });

  it("routes chat text to the matching workflow", () => {
    expect(detectRequestWorkflow("帮我做一支爆款复刻短片")).toBe("remix");
    expect(detectRequestWorkflow("生成极致纪实感 9:16 纪实视频提示词")).toBe("documentary-real-video");
    expect(detectRequestWorkflow("检查 ComfyUI 运维 安装依赖", "video-script")).toBe("comfy-ops");
    expect(detectRequestWorkflow("帮我剪辑时间线并调色")).toBe("editing");
    expect(detectRequestWorkflow("给这段口播加字幕并做字幕对齐")).toBe("subtitle");
    expect(detectRequestWorkflow("把成片渲染并导出审片")).toBe("render");
    expect(detectRequestWorkflow("把视频发布到抖音")).toBe("publish");
  });
});

describe("native editing/subtitle/render/publish skill routes", () => {
  it("loads the native project skill after master and before quality-gate", () => {
    for (const [workflow, skill] of [
      ["editing", "editing"],
      ["subtitle", "subtitle"],
      ["render", "render"],
      ["publish", "publish"],
    ] as const) {
      const result = resolveWorkflowSkills({ workflow });
      expect(result.skills.map((entry) => entry.id)).toEqual([
        "ai-fde-hub-master",
        skill,
        "quality-gate",
      ]);
      expect(result.missingSkillIds).toEqual([]);
    }
  });

  it("injects the native skill prompts from the synced catalog", () => {
    const prompt = resolveWorkflowSkillPrompt({ workflow: "render" });
    expect(prompt).toContain("audioEnhance");
    expect(prompt).toContain("look");
    expect(prompt).toContain("工作流输出/交付契约");
  });
});

describe("SkillsController", () => {
  it("reports the loaded catalog and workflow contracts", () => {
    const payload = new SkillsController().list() as {
      ok: boolean;
      counts: { skills: number; workflows: number };
      skills: Array<{ id: string }>;
      errors: unknown[];
    };
    expect(payload.ok).toBe(true);
    expect(payload.errors).toEqual([]);
    expect(payload.counts.skills).toBe(13);
    expect(payload.counts.workflows).toBeGreaterThanOrEqual(14);
    expect(payload.skills.map((skill) => skill.id)).toContain("digital-human-real");
    expect(payload.skills.map((skill) => skill.id)).toContain("documentary-real-video");
    expect(payload.skills.map((skill) => skill.id)).toContain("ai-fde-hub-master");
    expect(payload.skills.map((skill) => skill.id)).toEqual(
      expect.arrayContaining(["editing", "subtitle", "render", "publish"]),
    );
  });
});
