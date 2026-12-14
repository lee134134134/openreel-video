import test from "node:test";
import assert from "node:assert/strict";
import {
  parseWorkflow,
  validateWorkflow,
  workflowModelRefs,
  workflowNodeClasses,
} from "../src/comfy/validate.ts";
import type { ComfyObjectInfo } from "../src/comfy/client.ts";
import type { ModelIndex } from "../src/comfy/models.ts";

const INFO: ComfyObjectInfo = {
  CheckpointLoaderSimple: {
    input: { required: { ckpt_name: [["present.safetensors"], { tooltip: "checkpoint" }] } },
  },
  KSampler: {
    input: {
      required: {
        sampler_name: [["euler", "dpmpp_2m"], {}],
        seed: ["INT", {}],
        steps: ["INT", {}],
      },
    },
  },
  VAELoader: {
    input: { required: { vae_name: [["sub/vae.pt"], {}] } },
  },
  CLIPTextEncode: {
    input: { required: { text: ["STRING", {}], clip: ["CLIP", {}] } },
  },
};

const MODELS: ModelIndex = {
  checkpoints: [
    { category: "checkpoints", name: "present.safetensors", relPath: "present.safetensors", sizeBytes: 10, mtimeMs: 1 },
  ],
  vae: [{ category: "vae", name: "vae.pt", relPath: "sub/vae.pt", sizeBytes: 10, mtimeMs: 1 }],
  ipadapter: [],
};

test("validateWorkflow reports missing nodes, missing models and non-model warnings", () => {
  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "missing.safetensors" } },
    "2": { class_type: "KSampler", inputs: { sampler_name: "nope", seed: 1, steps: 20 } },
    "3": { class_type: "IPAdapter", inputs: { ipadapter_file: "ip-adapter_sd15.safetensors" } },
  };
  const report = validateWorkflow(workflow, INFO, MODELS);
  assert.equal(report.ok, false);
  assert.equal(report.nodeCount, 3);
  assert.deepEqual(report.missingNodes.map((node) => node.classType), ["IPAdapter"]);
  assert.equal(report.missingNodes[0]!.nodePack?.name, "ComfyUI_IPAdapter_plus");
  assert.equal(report.missingModels.length, 2);
  assert.ok(report.missingModels.some((model) => model.category === "checkpoints" && model.value === "missing.safetensors"));
  assert.ok(report.missingModels.some((model) => model.category === "ipadapter"));
  assert.ok(report.warnings.some((warning) => warning.includes("sampler_name")));
});

test("validateWorkflow accepts installed models, including subfolder references", () => {
  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "present.safetensors" } },
    "2": { class_type: "VAELoader", inputs: { vae_name: "vae.pt" } },
  };
  const report = validateWorkflow(workflow, INFO, MODELS);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missingModels, []);
});

test("validateWorkflow treats an empty model enum as a missing model", () => {
  const info: ComfyObjectInfo = {
    VAELoader: { input: { required: { vae_name: [[], {}] } } },
  };
  const report = validateWorkflow({ "1": { class_type: "VAELoader", inputs: { vae_name: "anything.pt" } } }, info, {});
  assert.equal(report.ok, false);
  assert.equal(report.missingModels.length, 1);
  assert.equal(report.missingModels[0]!.category, "vae");
});

test("workflowNodeClasses and workflowModelRefs collect unique references", () => {
  const workflow = parseWorkflow({
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "a.safetensors" } },
    "2": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "a.safetensors" } },
    "3": { class_type: "LoraLoader", inputs: { lora_name: "style.safetensors", text: "not a file" } },
  });
  assert.deepEqual(workflowNodeClasses(workflow), ["CheckpointLoaderSimple", "LoraLoader"]);
  const refs = workflowModelRefs(workflow);
  assert.equal(refs.length, 3);
  assert.equal(refs.filter((ref) => ref.category === "loras").length, 1);
});

test("parseWorkflow accepts JSON strings and rejects arrays", () => {
  assert.equal(Object.keys(parseWorkflow('{"1":{"class_type":"X"}}')).length, 1);
  assert.throws(() => parseWorkflow("[1,2]"), /API 格式对象/);
  assert.throws(() => parseWorkflow("{oops"), /合法 JSON/);
});
