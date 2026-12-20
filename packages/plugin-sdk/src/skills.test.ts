import { describe, expect, it } from "vitest";
import {
  BUILTIN_SKILLS,
  DEFAULT_SKILL_IDS_BY_CATEGORY,
  normalizeSkillRefs,
  resolveSkillPrompt,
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
