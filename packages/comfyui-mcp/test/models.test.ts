import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findInstalledModel,
  inferModelCategory,
  installedAlternatives,
  scanModels,
} from "../src/comfy/models.ts";

test("scanModels walks standard directories and ignores junk", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-models-"));
  try {
    fs.mkdirSync(path.join(root, "checkpoints", "SDXL"), { recursive: true });
    fs.mkdirSync(path.join(root, "loras", "nested"), { recursive: true });
    fs.mkdirSync(path.join(root, "text_encoders"), { recursive: true });
    fs.mkdirSync(path.join(root, "unknown_dir"), { recursive: true });
    fs.writeFileSync(path.join(root, "checkpoints", "SDXL", "base.safetensors"), "x");
    fs.writeFileSync(path.join(root, "checkpoints", "notes.txt"), "x");
    fs.writeFileSync(path.join(root, "checkpoints", "half.safetensors.part"), "x");
    fs.writeFileSync(path.join(root, "loras", "nested", "style.pt"), "x");
    fs.writeFileSync(path.join(root, "text_encoders", "t5.safetensors"), "x");
    fs.writeFileSync(path.join(root, "unknown_dir", "x.safetensors"), "x");

    const index = scanModels(root);
    assert.deepEqual(index.checkpoints?.map((file) => file.relPath), ["SDXL/base.safetensors"]);
    assert.deepEqual(index.loras?.map((file) => file.relPath), ["nested/style.pt"]);
    assert.equal(index.text_encoders?.length, 1);
    assert.equal(index.unknown_dir, undefined);

    const only = scanModels(root, { only: "loras" });
    assert.deepEqual(Object.keys(only), ["loras"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("findInstalledModel matches exact paths, suffixes and aliased dirs", () => {
  const index = {
    checkpoints: [
      { category: "checkpoints", name: "base.safetensors", relPath: "SDXL/base.safetensors", sizeBytes: 1, mtimeMs: 1 },
    ],
    text_encoders: [
      { category: "text_encoders", name: "t5.safetensors", relPath: "t5.safetensors", sizeBytes: 1, mtimeMs: 1 },
    ],
  };
  assert.equal(findInstalledModel(index, "checkpoints", "SDXL/base.safetensors")?.name, "base.safetensors");
  assert.equal(findInstalledModel(index, "checkpoints", "base.safetensors")?.name, "base.safetensors");
  // clip aliases text_encoders
  assert.equal(findInstalledModel(index, "clip", "t5.safetensors")?.name, "t5.safetensors");
  assert.equal(findInstalledModel(index, "checkpoints", "missing.safetensors"), undefined);
  assert.deepEqual(installedAlternatives(index, "clip"), ["t5.safetensors"]);
});

test("inferModelCategory uses input mapping, then file-name heuristics", () => {
  assert.equal(inferModelCategory("whatever.bin", "ckpt_name"), "checkpoints");
  assert.equal(inferModelCategory("ip-adapter_sd15.safetensors"), "ipadapter");
  assert.equal(inferModelCategory("4x-UltraSharp.pth"), "upscale_models");
  assert.equal(inferModelCategory("control_canny.safetensors"), "controlnet");
  assert.equal(inferModelCategory("wan2.1_i2v_14B.safetensors"), "unet");
  assert.equal(inferModelCategory("sdxl_base.safetensors"), "checkpoints");
});
