import { describe, expect, it } from "vitest";
import {
  BUILTIN_SKILLS,
  DEFAULT_SKILL_IDS_BY_CATEGORY,
  PROJECT_SKILL_IDS,
  PROJECT_SKILLS,
  SKILL_ROUTING_RULES,
  SKILL_WORKFLOWS,
  detectWorkflowId,
  getSkillWorkflow,
  normalizeSkillRefs,
  resolveSkillPrompt,
  resolveWorkflowSkillRefs,
  skillsForCategory,
} from "./skills";

describe("normalizeSkillRefs", () => {
  it("accepts ids and full refs, dropping empties and duplicates", () => {
    const refs = normalizeSkillRefs(["director", { id: "director" }, "", "custom-1"]);
    expect(refs.map((ref) => ref.id)).toEqual(["director", "custom-1"]);
  });
});

describe("resolveSkillPrompt", () => {
  it("resolves a built-in skill by id", () => {
    expect(resolveSkillPrompt(["director"])).toContain("电影导演");
  });

  it("uses the prompt carried by a custom skill and ignores unknown ids", () => {
    expect(resolveSkillPrompt([{ id: "custom-1", prompt: "只输出 JSON" }, "unknown"])).toBe("只输出 JSON");
  });

  it("returns an empty string when no skills are requested", () => {
    expect(resolveSkillPrompt()).toBe("");
    expect(resolveSkillPrompt([])).toBe("");
  });

  it("joins multiple skills with a blank line", () => {
    const prompt = resolveSkillPrompt([{ id: "a", prompt: "A" }, { id: "b", prompt: "B" }]);
    expect(prompt).toBe("A\n\nB");
  });
});

describe("skillsForCategory", () => {
  it("includes built-in and custom skills of the category only", () => {
    const custom = [
      { id: "custom-v", name: "V", description: "", category: "video" as const, prompt: "v" },
      { id: "custom-t", name: "T", description: "", category: "tts" as const, prompt: "t" },
    ];
    const video = skillsForCategory("video", custom);
    expect(video.some((skill) => skill.id === "director")).toBe(true);
    expect(video.some((skill) => skill.id === "custom-v")).toBe(true);
    expect(video.some((skill) => skill.id === "custom-t")).toBe(false);
  });

  it("has default video/oral-script skills and the FDE skill pack available", () => {
    expect(DEFAULT_SKILL_IDS_BY_CATEGORY.video).toContain("director");
    expect(DEFAULT_SKILL_IDS_BY_CATEGORY.video).toContain("fde-video-script");
    expect(DEFAULT_SKILL_IDS_BY_CATEGORY.tts).toContain("fde-oral-script");
    expect(DEFAULT_SKILL_IDS_BY_CATEGORY.oral).toEqual([]);
    expect(BUILTIN_SKILLS.length).toBeGreaterThan(1);
    expect(resolveSkillPrompt(["fde-video-script"])).toContain("AI FDE Hub");
    expect(resolveSkillPrompt(["fde-oral-script"])).toContain("口播");
    expect(resolveSkillPrompt(["fde-quality-gate"])).toContain("PASS");
  });
});

describe("AI FDE Hub project skill pack", () => {
  it("registers the thirteen project skills as built-ins with origin metadata", () => {
    const ids = [
      "ai-fde-hub-master",
      "article-research-writer",
      "article-to-spoken-script",
      "article-to-video-script",
      "content-repurposing",
      "technical-validation",
      "quality-gate",
      "editing",
      "subtitle",
      "render",
      "publish",
      "digital-human-real",
      "documentary-real-video",
    ];
    expect([...PROJECT_SKILL_IDS].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const skill = BUILTIN_SKILLS.find((entry) => entry.id === id);
      expect(skill?.builtin).toBe(true);
      expect(skill?.origin).toBe("project");
      expect(skill?.prompt.length).toBeGreaterThan(200);
      expect(resolveSkillPrompt([id])).toBe(skill?.prompt);
    }
    expect(PROJECT_SKILLS.every((skill) => skill.source?.endsWith("/SKILL.md"))).toBe(true);
  });

  it("exposes all routed workflows with master first and a release gate", () => {
    expect(SKILL_ROUTING_RULES.alwaysLoadFirst).toBe("ai-fde-hub-master");
    expect(SKILL_WORKFLOWS.length).toBeGreaterThanOrEqual(14);
    expect(SKILL_WORKFLOWS.map((workflow) => workflow.id)).toEqual(
      expect.arrayContaining(["editing", "subtitle", "render", "publish", "documentary-real-video"]),
    );
    for (const workflow of SKILL_WORKFLOWS) {
      expect(workflow.skills[0]).toBe("ai-fde-hub-master");
      if (workflow.id === "comfy-ops") {
        expect(workflow.skills).toContain("technical-validation");
      } else {
        expect(workflow.skills).toContain("quality-gate");
      }
      expect(workflow.inputContract.length).toBeGreaterThan(0);
      expect(workflow.outputContract.length).toBeGreaterThan(0);
      expect(getSkillWorkflow(workflow.id)?.skills).toEqual(workflow.skills);
    }
    expect(getSkillWorkflow("comfy-ops")?.skills).toEqual(["ai-fde-hub-master", "technical-validation"]);
  });
});

describe("resolveWorkflowSkillRefs", () => {
  it("loads master first, then workflow skills, deduping user skills", () => {
    const refs = resolveWorkflowSkillRefs("video-script", {
      skills: [{ id: "quality-gate" }, { id: "custom-1", prompt: "自定义" }, { id: "ai-fde-hub-master" }],
    });
    expect(refs.map((ref) => ref.id)).toEqual([
      "ai-fde-hub-master",
      "article-to-video-script",
      "quality-gate",
      "custom-1",
    ]);
  });

  it("appends optional technical validation only when requested", () => {
    expect(resolveWorkflowSkillRefs("oral-presenter").map((ref) => ref.id)).not.toContain("technical-validation");
    expect(
      resolveWorkflowSkillRefs("oral-presenter", { includeOptional: true }).map((ref) => ref.id),
    ).toContain("technical-validation");
  });

  it("still loads the master skill for an unknown workflow id", () => {
    expect(resolveWorkflowSkillRefs("unknown-workflow", { skills: [{ id: "custom-1", prompt: "x" }] }).map((ref) => ref.id))
      .toEqual([SKILL_ROUTING_RULES.alwaysLoadFirst, "custom-1"]);
  });
});

describe("detectWorkflowId", () => {
  it("routes requests to the matching workflow and keeps a fallback", () => {
    expect(detectWorkflowId("帮我做一支爆款复刻短片")).toBe("remix");
    expect(detectWorkflowId("生成极致纪实感手机随手拍和四视图定妆照")).toBe("documentary-real-video");
    expect(detectWorkflowId("把 PPT 数字人做成成片")).toBe("oral-presenter");
    expect(detectWorkflowId("请检查 ComfyUI 运维 安装依赖 报错")).toBe("comfy-ops");
    expect(detectWorkflowId("帮我剪辑时间线并调色")).toBe("editing");
    expect(detectWorkflowId("给视频加字幕")).toBe("subtitle");
    expect(detectWorkflowId("把成片渲染并导出审片")).toBe("render");
    expect(detectWorkflowId("把视频发布到抖音")).toBe("publish");
    expect(detectWorkflowId("完全无关的闲聊", "video-script")).toBe("video-script");
  });
});
