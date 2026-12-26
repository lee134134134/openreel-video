import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearSkillCatalogCache, findProjectRoot, loadSkillCatalog } from "./skill-loader";

const SKILL_IDS = [
  "ai-fde-hub-master",
  "article-research-writer",
  "article-to-spoken-script",
  "article-to-video-script",
  "content-repurposing",
  "quality-gate",
  "technical-validation",
  "editing",
  "subtitle",
  "render",
  "publish",
];

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-skills-"));
  tempRoots.push(root);
  return root;
}

function writeFile(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function skillFile(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

afterEach(() => {
  clearSkillCatalogCache();
  while (tempRoots.length) {
    const root = tempRoots.pop();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("loadSkillCatalog", () => {
  it("discovers the eleven synced OpenCode project skills and routed workflows", () => {
    const catalog = loadSkillCatalog({ root: findProjectRoot(), refresh: true });
    expect(catalog.source).toBe("opencode");
    expect(catalog.routingSource).toBe("disk");
    expect(catalog.errors).toEqual([]);
    expect(catalog.warnings).toEqual([]);
    expect(catalog.skills.map((skill) => skill.id).sort()).toEqual([...SKILL_IDS].sort());
    for (const skill of catalog.skills) {
      expect(skill.sourceKind).toBe("opencode");
      expect(skill.source.startsWith(".opencode/skills/")).toBe(true);
      expect(skill.prompt.length).toBeGreaterThan(100);
    }
    expect(catalog.workflows.length).toBeGreaterThanOrEqual(9);
    expect(catalog.workflows.find((workflow) => workflow.id === "oral-presenter")?.skills).toEqual([
      "ai-fde-hub-master",
      "article-to-spoken-script",
      "article-to-video-script",
      "quality-gate",
    ]);
  });

  it("validates frontmatter, directory-name match, canonical fallback and routing references", () => {
    const root = tempRoot();
    writeFile(root, ".opencode/skills/good-skill/SKILL.md", skillFile("good-skill", "可用技能", "正文内容"));
    writeFile(root, ".opencode/skills/bad-dir/SKILL.md", skillFile("other-name", "目录名不一致", "正文内容"));
    writeFile(root, ".opencode/skills/no-front/SKILL.md", "只有正文没有 frontmatter");
    writeFile(root, "skills/ai-fde-hub/00-canonical-only/SKILL.md", skillFile("canonical-only", "规范目录技能", "正文内容"));
    writeFile(
      root,
      "skills/skill-routing.json",
      JSON.stringify({
        version: 1,
        rules: { alwaysLoadFirst: "ai-fde-hub-master", releaseGate: "quality-gate" },
        workflows: {
          demo: {
            label: "演示",
            intents: ["演示"],
            skills: ["ai-fde-hub-master", "missing-skill"],
            optionalSkills: [],
            inputContract: ["输入"],
            outputContract: ["输出"],
          },
        },
      }),
    );

    const catalog = loadSkillCatalog({ root, refresh: true });
    expect(catalog.source).toBe("opencode");
    expect(catalog.skills.map((skill) => skill.id).sort()).toEqual(["canonical-only", "good-skill"]);
    expect(catalog.errors.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["name-mismatch", "missing-frontmatter", "routing-invalid"]),
    );
    expect(catalog.warnings.map((issue) => issue.code)).toContain("missing-in-opencode");
  });

  it("falls back to the generated skill pack and routing table when files are absent", () => {
    const root = tempRoot();
    writeFile(root, "skills/skill-routing.json", "{}");
    const catalog = loadSkillCatalog({ root, refresh: true });
    expect(catalog.source).toBe("generated");
    expect(catalog.routingSource).toBe("generated");
    expect(catalog.skills.map((skill) => skill.id).sort()).toEqual([...SKILL_IDS].sort());
    expect(catalog.warnings.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["generated-fallback", "routing-fallback"]),
    );
    expect(catalog.workflows.length).toBeGreaterThanOrEqual(9);
  });
});
