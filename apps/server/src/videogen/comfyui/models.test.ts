import { describe, it, expect } from "vitest";
import { resolveWorkflowModels, type ComfyObjectInfo } from "./models";

function info(models: Record<string, string[]> = {}): ComfyObjectInfo {
  return {
    CheckpointLoaderSimple: {
      input: { required: { ckpt_name: [models.checkpoints ?? [], { tooltip: "checkpoint" }] } },
    },
    UNETLoader: {
      input: { required: { unet_name: [models.unets ?? [], {}], weight_dtype: [["default", "fp8"], {}] } },
    },
    KSampler: {
      input: {
        required: {
          sampler_name: [["euler", "dpmpp_2m"], {}],
          seed: ["INT", {}],
        },
      },
    },
    LTXVImgToVideo: {
      input: { required: {} },
    },
  };
}

function workflow(overrides: Record<string, unknown> = {}) {
  return {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sd_xl_base_1.0.safetensors" } },
    "2": { class_type: "KSampler", inputs: { sampler_name: "dpmpp_2m", seed: 7 } },
    ...overrides,
  };
}

describe("resolveWorkflowModels", () => {
  it("substitutes a model that ComfyUI doesn't have with an installed one", () => {
    const result = resolveWorkflowModels(workflow(), info({ checkpoints: ["v1-5-pruned-emaonly.safetensors"] }));
    const node = result.workflow["1"] as { inputs: Record<string, unknown> };
    expect(node.inputs.ckpt_name).toBe("v1-5-pruned-emaonly.safetensors");
    expect(result.warnings[0]).toContain("sd_xl_base_1.0.safetensors");
    expect(result.warnings[0]).toContain("v1-5-pruned-emaonly.safetensors");
  });

  it("keeps a model ComfyUI already has and leaves non-model enums untouched", () => {
    const result = resolveWorkflowModels(
      workflow({
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "installed.safetensors" } },
        "2": { class_type: "KSampler", inputs: { sampler_name: "not-a-sampler", seed: 7 } },
      }),
      info({ checkpoints: ["installed.safetensors"] }),
    );
    expect(result.warnings).toEqual([]);
    const checkpoint = result.workflow["1"] as { inputs: Record<string, unknown> };
    const sampler = result.workflow["2"] as { inputs: Record<string, unknown> };
    expect(checkpoint.inputs.ckpt_name).toBe("installed.safetensors");
    // ComfyUI reports the sampler itself; silently changing it would alter the render.
    expect(sampler.inputs.sampler_name).toBe("not-a-sampler");
  });

  it("fails with an actionable message when the model category is empty", () => {
    expect(() => resolveWorkflowModels(workflow(), info({ checkpoints: [] })))
      .toThrow(/缺少模型.*models\/checkpoints.*COMFYUI_CHECKPOINT/);
  });

  it("fails when the workflow needs a node class this ComfyUI doesn't have", () => {
    const wf = workflow({
      "9": { class_type: "IPAdapterUnifiedLoader", inputs: { model: ["1", 0], preset: "FACEID" } },
    });
    expect(() => resolveWorkflowModels(wf, info({ checkpoints: ["x.safetensors"] })))
      .toThrow(/缺少节点.*节点 9: IPAdapterUnifiedLoader/);
  });

  it("reports every missing model input across loaders", () => {
    const wf = {
      "1": { class_type: "UNETLoader", inputs: { unet_name: "wan.safetensors", weight_dtype: "default" } },
    };
    expect(() => resolveWorkflowModels(wf, info({ unets: [] }))).toThrow(/UNETLoader\.unet_name/);
  });

  it("refuses to put a video checkpoint into a text-to-image graph (black stills)", () => {
    expect(() => resolveWorkflowModels(workflow(), info({ checkpoints: ["ltx-video-2b-v0.9.5.safetensors"] })))
      .toThrow(/全是视频模型.*黑屏/);
  });

  it("prefers the matching family for a video graph", () => {
    const wf = {
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "missing.safetensors" } },
      "2": { class_type: "LTXVImgToVideo", inputs: {} },
    };
    const result = resolveWorkflowModels(wf, info({
      checkpoints: ["v1-5-pruned-emaonly.safetensors", "ltx-video-2b-v0.9.5.safetensors"],
    }));
    const node = result.workflow["1"] as { inputs: Record<string, unknown> };
    expect(node.inputs.ckpt_name).toBe("ltx-video-2b-v0.9.5.safetensors");
  });
});
