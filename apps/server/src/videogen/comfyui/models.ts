import type { WorkflowTemplate } from "./workflows";

/**
 * Workflow preflight against ComfyUI's own `/object_info`:
 *
 * ComfyUI validates every input against the values it currently has installed.
 * A template that hardcodes a model file (e.g. `sd_xl_base_1.0.safetensors`)
 * fails with an opaque `value_not_in_list` 400 on machines that only have a
 * different checkpoint. Instead of failing, substitute the first installed
 * model for known model-selection inputs, and raise a readable error when a
 * whole model category is empty or a workflow needs a node class this ComfyUI
 * doesn't have.
 */

export interface ComfyNodeSpec {
  input?: {
    required?: Record<string, unknown>;
    optional?: Record<string, unknown>;
  };
}

export type ComfyObjectInfo = Record<string, ComfyNodeSpec>;

/** Coarse model family inferred from a filename. Used to stop a video
 *  checkpoint (LTX/Wan) from being substituted into a text-to-image graph,
 *  which silently produces black stills, and to prefer the matching video
 *  family when several are installed. */
export type ModelFamily = "image" | "ltx" | "wan" | "video";

const LTX_NAME = /ltx/i;
const WAN_NAME = /(^|[^a-z])wan[._ -]?\d/i;
const VIDEO_NAME = /(^|[^a-z])(ltx|wan\d?|hunyuan|svd|stable[._ -]?video|cogvideo|mochi|minimax|i2v|t2v|flf2v)([^a-z]|$)/i;

export function modelFamily(fileName: string): ModelFamily {
  const name = String(fileName ?? "");
  if (LTX_NAME.test(name)) return "ltx";
  if (WAN_NAME.test(name) || /wan/i.test(name)) return "wan";
  if (VIDEO_NAME.test(name)) return "video";
  return "image";
}

/** Which family a workflow is built for, from its node classes. */
export function workflowModelFamily(workflow: WorkflowTemplate): ModelFamily | "any" {
  const classes = Object.values(workflow).map((node) =>
    String((node as Record<string, unknown> | null)?.class_type ?? ""),
  );
  if (classes.some((type) => /ltx/i.test(type))) return "ltx";
  if (classes.some((type) => /^wan/i.test(type))) return "wan";
  if (classes.some((type) => /SaveImage|Empty.*Latent|CheckpointLoaderSimple/.test(type))) return "image";
  return "any";
}

/** Inputs that select an installed model file: what to try when one is missing. */
const MODEL_INPUTS: Record<string, { dir: string; env: string }> = {
  ckpt_name: { dir: "models/checkpoints", env: "COMFYUI_CHECKPOINT" },
  unet_name: { dir: "models/unet（或 models/diffusion_models）", env: "COMFYUI_UNET" },
  clip_name: { dir: "models/clip（或 models/text_encoders）", env: "COMFYUI_CLIP" },
  clip_name1: { dir: "models/clip（或 models/text_encoders）", env: "COMFYUI_FLUX_CLIP1" },
  clip_name2: { dir: "models/clip（或 models/text_encoders）", env: "COMFYUI_FLUX_CLIP2" },
  clip_name3: { dir: "models/clip（或 models/text_encoders）", env: "COMFYUI_CLIP" },
  vae_name: { dir: "models/vae", env: "COMFYUI_VAE" },
  lora_name: { dir: "models/loras", env: "COMFYUI_LORA" },
};

export class ComfyWorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComfyWorkflowError";
  }
}

export interface PreparedWorkflow {
  workflow: WorkflowTemplate;
  warnings: string[];
}

function nodeInputSpecs(spec: ComfyNodeSpec | undefined): Record<string, unknown> {
  return { ...(spec?.input?.required ?? {}), ...(spec?.input?.optional ?? {}) };
}

/** `[["a","b"], {tooltip}]` (or a bare string list) -> ["a","b"]; anything else -> undefined.
 *  An empty list is a valid enum with zero options (nothing installed), not "no constraint". */
function enumOptions(spec: unknown): string[] | undefined {
  if (!Array.isArray(spec)) return undefined;
  const list = Array.isArray(spec[0]) ? spec[0] : spec;
  if (!list.every((item) => typeof item === "string")) return undefined;
  return list as string[];
}

export function resolveWorkflowModels(
  workflow: WorkflowTemplate,
  info: ComfyObjectInfo,
): PreparedWorkflow {
  const missingNodes: string[] = [];
  const missingModels: string[] = [];
  const warnings: string[] = [];
  const next: WorkflowTemplate = {};
  const desiredFamily = workflowModelFamily(workflow);

  for (const [nodeId, raw] of Object.entries(workflow)) {
    const node = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const classType = String(node.class_type ?? "");
    const spec = info[classType];
    if (!spec) {
      missingNodes.push(`节点 ${nodeId}: ${classType || "(unknown)"}`);
      next[nodeId] = raw;
      continue;
    }
    const inputs = { ...((node.inputs ?? {}) as Record<string, unknown>) };
    const specs = nodeInputSpecs(spec);
    for (const [inputName, value] of Object.entries(inputs)) {
      if (typeof value !== "string") continue;
      const options = enumOptions(specs[inputName]);
      if (!options || options.includes(value)) continue;
      const requirement = MODEL_INPUTS[inputName];
      // Non-model enums (sampler, scheduler, format...) are left untouched:
      // substituting them would silently change the render, and ComfyUI's
      // rejection now includes the received value and the allowed list.
      if (!requirement) continue;
      if (options.length === 0) {
        missingModels.push(
          `${classType}.${inputName}（节点 ${nodeId}）: 没有已安装模型，请把模型放入 ComfyUI 的 ${requirement.dir}，或设置 ${requirement.env} 指向已安装模型`,
        );
        continue;
      }
      const picked = pickModel(options, desiredFamily);
      if (!picked) {
        // An image graph that can only see video checkpoints is the exact
        // configuration that renders black keyframes; fail with the cause
        // instead of submitting it.
        missingModels.push(
          `${classType}.${inputName}（节点 ${nodeId}）: 已安装的模型全是视频模型（${options.join(", ")}），文生图会得到黑屏。请安装图像 checkpoint，或用 ${requirement.env} 指定一个图像模型`,
        );
        continue;
      }
      inputs[inputName] = picked;
      warnings.push(
        `ComfyUI 未安装模型 "${value}"（${classType}.${inputName}），已自动改用 "${picked}"`,
      );
    }
    next[nodeId] = { ...node, inputs };
  }

  if (missingNodes.length) {
    throw new ComfyWorkflowError(
      `ComfyUI 缺少节点: ${missingNodes.join("；")}。请在 ComfyUI 安装对应插件（如 IPAdapter、Wan 视频节点）后重试。`,
    );
  }
  if (missingModels.length) {
    throw new ComfyWorkflowError(`ComfyUI 缺少模型: ${missingModels.join("；")}`);
  }
  return { workflow: next, warnings };
}

/**
 * Choose an installed model for a missing one:
 * - image graphs never accept a video checkpoint (black frames);
 * - video graphs prefer the matching family (LTX graph → LTX model);
 * - otherwise keep ComfyUI's first option so behavior stays predictable.
 * Returns undefined when every option is unusable for this graph.
 */
export function pickModel(options: string[], desired: ModelFamily | "any"): string | undefined {
  if (!options.length) return undefined;
  if (desired === "image") {
    const images = options.filter((option) => modelFamily(option) === "image");
    return images[0];
  }
  if (desired === "ltx" || desired === "wan") {
    const match = options.find((option) => modelFamily(option) === desired);
    if (match) return match;
  }
  return options[0];
}
