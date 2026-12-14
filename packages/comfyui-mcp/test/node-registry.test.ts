import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BUILTIN_NODE_PACKS,
  findNodePack,
  loadNodeRegistry,
  packsFromManagerMap,
} from "../src/comfy/node-registry.ts";

test("built-in registry maps mainstream class types", () => {
  assert.equal(findNodePack("IPAdapterUnifiedLoader")?.name, "ComfyUI_IPAdapter_plus");
  assert.equal(findNodePack("ImpactFaceDetailer")?.name, "ComfyUI-Impact-Pack");
  assert.equal(findNodePack("UnetLoaderGGUF")?.name, "ComfyUI-GGUF");
  assert.equal(findNodePack("VHS_VideoCombine")?.name, "ComfyUI-VideoHelperSuite");
  assert.equal(findNodePack("CannyEdgePreprocessor")?.name, "comfyui_controlnet_aux");
  assert.equal(findNodePack("TotallyUnknownNode"), undefined);
});

test("all built-in repos are https and unique", () => {
  const repos = BUILTIN_NODE_PACKS.map((pack) => pack.repo);
  assert.equal(new Set(repos).size, repos.length);
  for (const repo of repos) assert.match(repo, /^https:\/\//);
});

test("loadNodeRegistry merges a local JSON registry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-registry-"));
  try {
    const file = path.join(dir, "registry.json");
    fs.writeFileSync(file, JSON.stringify({
      packs: [{ name: "MyPack", repo: "https://github.com/me/MyPack", patterns: ["^MyNode"] }],
    }));
    const packs = loadNodeRegistry(file);
    assert.equal(packs.length, BUILTIN_NODE_PACKS.length + 1);
    assert.equal(findNodePack("MyNodeThing", packs)?.name, "MyPack");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("packsFromManagerMap converts extension-node-map entries", () => {
  const packs = packsFromManagerMap({
    "https://github.com/me/SomePack": [["SomeNode", "OtherNode"], { title: "Some Pack" }],
    "not-a-repo": [["Ignored"]],
  });
  assert.equal(packs.length, 1);
  assert.equal(packs[0]!.name, "Some Pack");
  assert.equal(findNodePack("OtherNode", packs)?.name, "Some Pack");
});
