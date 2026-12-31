import { describe, expect, it } from "vitest";
import { PluginManifestError, validateManifest } from "./manifest";

const base = {
  id: "publish-demo",
  name: "Demo Connector",
  version: "1.0.0",
  description: "test",
  abi: "1.0",
  capabilities: ["publish"],
};

describe("validateManifest", () => {
  it("accepts legacy manifests without v2 fields", () => {
    expect(validateManifest(base)).toMatchObject({ id: "publish-demo", capabilities: ["publish"] });
  });

  it("accepts v2 permissions, actions, skills, mcp and categories", () => {
    const manifest = validateManifest({
      ...base,
      permissions: ["net:api.example.com", "net:*.cdn.example.com", "fs:project", "env:read", "publish:write"],
      actions: [
        { id: "upload-draft", title: "上传草稿", effect: "write", inputSchema: { type: "object" }, run: { tool: "publish_video" } },
        { id: "probe", title: "探测", run: { script: "scripts/probe.cjs" } },
      ],
      skills: ["skills/publish-demo/SKILL.md"],
      mcp: "mcp.json",
      categories: ["publish", "video"],
    });
    expect(manifest.actions).toHaveLength(2);
    expect(manifest.permissions).toContain("net:api.example.com");
  });

  it("accepts a declarative cost field and rejects unknown values", () => {
    expect(validateManifest({ ...base, cost: "free" }).cost).toBe("free");
    expect(validateManifest({ ...base, cost: "generation" }).cost).toBe("generation");
    try {
      validateManifest({ ...base, cost: "paid" });
      throw new Error("expected PluginManifestError");
    } catch (error) {
      expect(error).toBeInstanceOf(PluginManifestError);
      expect((error as PluginManifestError).message).toContain('cost must be "free" or "generation"');
    }
  });

  it("rejects unknown permissions and invalid action/skill paths", () => {
    const read = (value: unknown): string[] => {
      try {
        validateManifest(value);
        return [];
      } catch (error) {
        expect(error).toBeInstanceOf(PluginManifestError);
        return (error as PluginManifestError).message.split("; ");
      }
    };
    expect(read({ ...base, permissions: ["shell:all"] }).some((m) => m.includes("unknown permissions"))).toBe(true);
    expect(read({ ...base, mcp: "../mcp.json" }).some((m) => m.includes("mcp must be a relative path"))).toBe(true);
    expect(read({ ...base, skills: ["/abs/SKILL.md"] }).some((m) => m.includes("skills must be an array"))).toBe(true);
    const actionIssues = read({
      ...base,
      actions: [
        { id: "Bad ID", title: "", run: {} },
        { id: "probe", title: "dup", effect: "delete", run: { script: "../x.cjs" } },
        { id: "probe", title: "dup2", run: { tool: "x" } },
      ],
    });
    expect(actionIssues.some((m) => m.includes("actions[0].id"))).toBe(true);
    expect(actionIssues.some((m) => m.includes("actions[0].title"))).toBe(true);
    expect(actionIssues.some((m) => m.includes("actions[0].run requires"))).toBe(true);
    expect(actionIssues.some((m) => m.includes("duplicates"))).toBe(true);
    expect(actionIssues.some((m) => m.includes("actions[1].effect"))).toBe(true);
    expect(actionIssues.some((m) => m.includes("actions[1].run.script"))).toBe(true);
  });
});
