import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseWorkflow } from "../src/comfy/validate.ts";
import { loadTemplate, loadTemplateDefaults } from "../src/comfy/templates.ts";
import { loadTemplateAvailability } from "../src/tools/common.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const WORKFLOWS = path.join(REPO_ROOT, "skills", "comfyui-autonomous", "workflows");

function tokensIn(value: unknown, found: Set<string>): Set<string> {
  if (typeof value === "string") {
    for (const match of value.matchAll(/__([A-Z0-9_]+)__/g)) found.add(match[1]!);
  } else if (Array.isArray(value)) {
    for (const item of value) tokensIn(item, found);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) tokensIn(item, found);
  }
  return found;
}

function templateNames(): string[] {
  return fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".json") && name !== "index.json" && !name.endsWith(".defaults.json"))
    .map((name) => name.replace(/\.json$/, ""))
    .sort();
}

test("golden templates exist and are valid API-format graphs", () => {
  const names = templateNames();
  assert.deepEqual(names, [
    "storyboard-character-consistency",
    "storyboard-first-frame",
    "storyboard-upscale-detail",
  ]);
  for (const name of names) {
    const loaded = loadTemplate(name, [WORKFLOWS]);
    const workflow = parseWorkflow(loaded.workflow);
    const ids = new Set(Object.keys(workflow));
    for (const [nodeId, node] of Object.entries(workflow)) {
      for (const value of Object.values(node.inputs ?? {})) {
        if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string") continue;
        assert.ok(ids.has(value[0]), `${name}: 节点 ${nodeId} 连接到不存在的节点 ${value[0]}`);
      }
    }
  }
});

test("every placeholder is defaulted or declared as a required parameter", () => {
  const index = JSON.parse(fs.readFileSync(path.join(WORKFLOWS, "index.json"), "utf8")) as Array<{
    name: string;
    requiredParams?: string[];
  }>;
  for (const name of templateNames()) {
    const loaded = loadTemplate(name, [WORKFLOWS]);
    const defaults = loadTemplateDefaults(loaded.file);
    const required = new Set(index.find((entry) => entry.name === name)?.requiredParams ?? []);
    const tokens = tokensIn(loaded.workflow, new Set());
    for (const token of tokens) {
      assert.ok(
        defaults[token] !== undefined || required.has(token),
        `${name}: 占位符 __${token}__ 既没有默认值，也没有在 index.json requiredParams 中声明`,
      );
    }
  }
});

test("index.json marks unavailable templates with explicit reasons", () => {
  const dirs = [WORKFLOWS];
  const first = loadTemplateAvailability("storyboard-first-frame", dirs);
  assert.equal(first?.status, "available");
  const character = loadTemplateAvailability("storyboard-character-consistency", dirs);
  assert.equal(character?.status, "unavailable");
  assert.match(character?.reason ?? "", /ControlNet|OpenPose/);
  const upscale = loadTemplateAvailability("storyboard-upscale-detail", dirs);
  assert.equal(upscale?.status, "unavailable");
  assert.match(upscale?.reason ?? "", /upscale_models/);
});

test("defaults never reference tokens the template does not use", () => {
  for (const name of templateNames()) {
    const loaded = loadTemplate(name, [WORKFLOWS]);
    const tokens = tokensIn(loaded.workflow, new Set());
    for (const key of Object.keys(loadTemplateDefaults(loaded.file))) {
      assert.ok(tokens.has(key), `${name}: defaults.json 里的 ${key} 在模板中不存在`);
    }
  }
});
