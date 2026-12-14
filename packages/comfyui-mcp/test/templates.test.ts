import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fillTemplate, loadTemplate, sanitizeTemplateName, saveSkillWorkflow } from "../src/comfy/templates.ts";

const SIMPLE = {
  "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "__CHECKPOINT__" } },
  "2": { class_type: "KSampler", inputs: { seed: "__SEED__", steps: "__STEPS__", cfg: 6.5, sampler_name: "euler" } },
  "3": { class_type: "CLIPTextEncode", inputs: { text: "masterpiece, __PROMPT__, __STYLE__" } },
};

test("fillTemplate keeps exact numeric tokens as numbers", () => {
  const filled = fillTemplate(SIMPLE, { CHECKPOINT: "sdxl.safetensors", SEED: 42, STEPS: 24, PROMPT: "城市夜景" });
  const node1 = filled["1"] as { inputs: Record<string, unknown> };
  const node2 = filled["2"] as { inputs: Record<string, unknown> };
  const node3 = filled["3"] as { inputs: Record<string, unknown> };
  assert.equal(node1.inputs.ckpt_name, "sdxl.safetensors");
  assert.equal(node2.inputs.seed, 42);
  assert.equal(node2.inputs.steps, 24);
  assert.equal(node3.inputs.text, "masterpiece, 城市夜景, __STYLE__");
});

test("loadTemplate resolves bare names and rejects invalid workflows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-tpl-"));
  try {
    fs.writeFileSync(path.join(dir, "demo.json"), JSON.stringify(SIMPLE));
    const loaded = loadTemplate("demo", [dir]);
    assert.equal(loaded.name, "demo");
    assert.equal(Object.keys(loaded.workflow).length, 3);
    assert.throws(() => loadTemplate("missing", [dir]), /找不到工作流模板/);
    fs.writeFileSync(path.join(dir, "bad.json"), JSON.stringify([1, 2, 3]));
    assert.throws(() => loadTemplate("bad", [dir]), /API 格式对象/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeTemplateName keeps safe names and rejects traversal", () => {
  assert.equal(sanitizeTemplateName("my  workflow.json"), "my-workflow");
  assert.equal(sanitizeTemplateName("storyboard_v2"), "storyboard_v2");
  assert.throws(() => sanitizeTemplateName("../etc/passwd"), (error: Error) => error.message.includes("非法模板名"));
  assert.throws(() => sanitizeTemplateName(""), /非法模板名/);
});

test("saveSkillWorkflow writes the workflow and an index entry, refuses silent overwrite", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-skill-"));
  try {
    const first = saveSkillWorkflow({
      skillDir: dir,
      name: "storyboard-test",
      description: "分镜首帧测试",
      workflow: SIMPLE,
      tags: ["分镜"],
    });
    assert.equal(first.overwritten, false);
    assert.ok(fs.existsSync(first.file));
    const index = JSON.parse(fs.readFileSync(first.indexFile, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(index.length, 1);
    assert.equal(index[0]!.description, "分镜首帧测试");

    assert.throws(
      () => saveSkillWorkflow({ skillDir: dir, name: "storyboard-test", description: "x", workflow: SIMPLE }),
      /已存在/,
    );
    const second = saveSkillWorkflow({
      skillDir: dir,
      name: "storyboard-test",
      description: "更新后的场景",
      workflow: SIMPLE,
      overwrite: true,
    });
    assert.equal(second.overwritten, true);
    const updated = JSON.parse(fs.readFileSync(second.indexFile, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.description, "更新后的场景");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveSkillWorkflow rejects a non API-format workflow", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-skill-bad-"));
  try {
    assert.throws(
      () => saveSkillWorkflow({ skillDir: dir, name: "bad", description: "d", workflow: { "1": { inputs: {} } } }),
      /class_type/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
