import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ComfyUiEnvironmentService, resolveComfyDir } from "./environment";

let dir = "";
const savedEnv: Record<string, string | undefined> = {};

function saveEnv(...keys: string[]): void {
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("ComfyUiEnvironmentService", () => {
  it("probes reachable nodes and lists custom nodes", async () => {
    saveEnv("COMFYUI_DIR", "COMFYUI_CUSTOM_NODES_DIR", "COMFYUI_LIPSYNC_WORKFLOW");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-env-"));
    fs.mkdirSync(path.join(dir, "custom_nodes", "ComfyUI-Foo"), { recursive: true });
    process.env.COMFYUI_DIR = dir;
    const comfy = {
      config: () => ({ baseUrl: "http://127.0.0.1:1" }),
      isAvailable: async () => true,
      objectInfo: async () => ({ KSampler: {}, FooNode: {} }),
    };
    const environment = await new ComfyUiEnvironmentService(comfy as never).probe();
    expect(environment.reachable).toBe(true);
    expect(environment.nodeCount).toBe(2);
    expect(environment.nodeClasses).toEqual(["FooNode", "KSampler"]);
    expect(environment.customNodes).toEqual(["ComfyUI-Foo"]);
    expect(environment.writable).toBe(true);
    expect(environment.customNodesDir).toBe(path.join(dir, "custom_nodes"));
  });

  it("marks a placeholder lip-sync workflow as not ready with a reason", async () => {
    saveEnv("COMFYUI_DIR", "COMFYUI_CUSTOM_NODES_DIR", "COMFYUI_LIPSYNC_WORKFLOW");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-env-"));
    const workflow = path.join(dir, "lipsync.json");
    fs.writeFileSync(workflow, JSON.stringify({
      "1": { class_type: "TODO_MuseTalk_Or_LipSync_Node", inputs: {} },
    }));
    process.env.COMFYUI_LIPSYNC_WORKFLOW = workflow;
    const comfy = {
      config: () => ({ baseUrl: "http://127.0.0.1:1" }),
      isAvailable: async () => true,
      objectInfo: async () => ({ KSampler: {}, FooNode: {} }),
    };
    const environment = await new ComfyUiEnvironmentService(comfy as never).probe();
    expect(environment.lipSyncReady).toBe(false);
    expect(environment.lipSyncReason).toContain("占位模板");
  });

  it("reports missing ComfyUI nodes for a configured lip-sync workflow", async () => {
    saveEnv("COMFYUI_DIR", "COMFYUI_CUSTOM_NODES_DIR", "COMFYUI_LIPSYNC_WORKFLOW");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-env-"));
    const workflow = path.join(dir, "lipsync.json");
    fs.writeFileSync(workflow, JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "__IMAGE__" } },
      "2": { class_type: "MuseTalkNode", inputs: {} },
    }));
    process.env.COMFYUI_LIPSYNC_WORKFLOW = workflow;
    const comfy = {
      config: () => ({ baseUrl: "http://127.0.0.1:1" }),
      isAvailable: async () => true,
      objectInfo: async () => ({ LoadImage: {} }),
    };
    const environment = await new ComfyUiEnvironmentService(comfy as never).probe();
    expect(environment.lipSyncReady).toBe(false);
    expect(environment.lipSyncReason).toContain("MuseTalkNode");
  });

  it("reports an actionable error when ComfyUI is not configured", async () => {
    const comfy = { config: () => undefined };
    const environment = await new ComfyUiEnvironmentService(comfy as never).probe();
    expect(environment.configured).toBe(false);
    expect(environment.reachable).toBe(false);
    expect(environment.error).toContain("COMFYUI_BASE_URL");
  });

  it("resolves COMFYUI_DIR before the default locations", () => {
    saveEnv("COMFYUI_DIR");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-dir-"));
    process.env.COMFYUI_DIR = dir;
    expect(resolveComfyDir()).toBe(dir);
  });
});
