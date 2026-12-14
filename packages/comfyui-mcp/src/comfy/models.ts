import * as fs from "node:fs";
import * as path from "node:path";

export const MODEL_EXTS = new Set([".safetensors", ".gguf", ".pth", ".pt", ".ckpt", ".bin", ".onnx", ".sft", ".pkl"]);

/** Standard ComfyUI model directories this project cares about. */
export const PRIMARY_MODEL_DIRS = [
  "checkpoints",
  "loras",
  "controlnet",
  "vae",
  "upscale_models",
  "unet",
  "diffusion_models",
  "clip",
  "text_encoders",
  "clip_vision",
  "ipadapter",
  "insightface",
  "embeddings",
  "style_models",
  "gligen",
  "photomaker",
  "animatediff_models",
  "animatediff_motion_lora",
  "hypernetworks",
] as const;

/** Directories that hold the same kind of file under different ComfyUI versions. */
export const MODEL_DIR_ALIASES: Record<string, string[]> = {
  unet: ["unet", "diffusion_models"],
  diffusion_models: ["diffusion_models", "unet"],
  clip: ["clip", "text_encoders"],
  text_encoders: ["text_encoders", "clip"],
  upscale_models: ["upscale_models", "upscale"],
  ipadapter: ["ipadapter", "ip-adapter"],
};

export interface ModelFile {
  category: string;
  /** File name (may repeat across subdirectories). */
  name: string;
  /** Path relative to the category directory, forward slashes. */
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export type ModelIndex = Record<string, ModelFile[]>;

export interface ScanModelsOptions {
  only?: string;
  maxPerCategory?: number;
  maxDepth?: number;
}

function walk(
  root: string,
  dir: string,
  depth: number,
  maxDepth: number,
  out: Array<{ relPath: string; sizeBytes: number; mtimeMs: number }>,
  cap: number,
): void {
  if (depth > maxDepth || out.length >= cap) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= cap) return;
    if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, depth + 1, maxDepth, out, cap);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".part") || entry.name.endsWith(".tmp")) continue;
    if (!MODEL_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    try {
      const stat = fs.statSync(full);
      out.push({
        relPath: path.relative(root, full).split(path.sep).join("/"),
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // unreadable entry: ignore
    }
  }
}

/** Scan `models/<category>` recursively; unknown categories are ignored. */
export function scanModels(modelsDir: string | undefined, options: ScanModelsOptions = {}): ModelIndex {
  const index: ModelIndex = {};
  if (!modelsDir || !fs.existsSync(modelsDir)) return index;
  const categories = options.only ? [options.only] : [...PRIMARY_MODEL_DIRS];
  const maxDepth = options.maxDepth ?? 4;
  const cap = options.maxPerCategory ?? 5_000;
  for (const category of categories) {
    const dir = path.join(modelsDir, category);
    if (!fs.existsSync(dir)) continue;
    const found: Array<{ relPath: string; sizeBytes: number; mtimeMs: number }> = [];
    walk(dir, dir, 0, maxDepth, found, cap);
    index[category] = found.map((item) => ({
      category,
      name: path.posix.basename(item.relPath),
      relPath: item.relPath,
      sizeBytes: item.sizeBytes,
      mtimeMs: item.mtimeMs,
    }));
  }
  return index;
}

/** Flatten an index to `category:relPath` strings (used for prompts and reports). */
export function modelNames(index: ModelIndex): string[] {
  return Object.values(index)
    .flat()
    .map((file) => `${file.category}/${file.relPath}`);
}

export function categoriesFor(category: string): string[] {
  return MODEL_DIR_ALIASES[category] ?? [category];
}

/**
 * Is `requested` installed under `category`? ComfyUI references may be a bare
 * file name or a subfolder path, and the same family lives in aliased dirs.
 */
export function findInstalledModel(
  index: ModelIndex,
  category: string,
  requested: string,
): ModelFile | undefined {
  const wanted = requested.replace(/\\/g, "/").replace(/^\.?\//, "");
  const wantedBase = path.posix.basename(wanted);
  for (const dir of categoriesFor(category)) {
    const files = index[dir] ?? [];
    const exact = files.find((file) => file.relPath === wanted);
    if (exact) return exact;
    const bySuffix = files.find((file) => file.relPath.endsWith(`/${wanted}`));
    if (bySuffix) return bySuffix;
    const byBase = files.filter((file) => file.name === wantedBase);
    if (byBase.length === 1) return byBase[0];
  }
  return undefined;
}

export function installedAlternatives(index: ModelIndex, category: string, max = 12): string[] {
  const names: string[] = [];
  for (const dir of categoriesFor(category)) {
    for (const file of index[dir] ?? []) {
      if (!names.includes(file.relPath)) names.push(file.relPath);
      if (names.length >= max) return names;
    }
  }
  return names;
}

/** Input name -> model directory for well-known ComfyUI loaders. */
const INPUT_MODEL_DIRS: Record<string, string> = {
  ckpt_name: "checkpoints",
  lora_name: "loras",
  control_net_name: "controlnet",
  vae_name: "vae",
  upscale_model_name: "upscale_models",
  unet_name: "unet",
  clip_name: "clip",
  clip_name1: "clip",
  clip_name2: "clip",
  clip_name3: "clip",
  clip_name4: "clip",
  clip_vision: "clip_vision",
  ipadapter_file: "ipadapter",
  ipadapter: "ipadapter",
  style_model_name: "style_models",
  gligen_name: "gligen",
  photomaker_model_name: "photomaker",
  insightface: "insightface",
  embedding_name: "embeddings",
};

/** Node-class-specific overrides for ambiguous input names. */
const CLASS_INPUT_MODEL_DIRS: Record<string, string> = {
  "UpscaleModelLoader.model_name": "upscale_models",
  "ControlNetLoader.control_net_name": "controlnet",
  "CLIPVisionLoader.clip_name": "clip_vision",
  "UNETLoader.unet_name": "unet",
  "UnetLoaderGGUF.unet_name": "unet",
  "DualCLIPLoader.clip_name1": "clip",
  "DualCLIPLoader.clip_name2": "clip",
  "TripleCLIPLoader.clip_name1": "clip",
  "TripleCLIPLoader.clip_name2": "clip",
  "TripleCLIPLoader.clip_name3": "clip",
  "IPAdapterModelLoader.ipadapter_file": "ipadapter",
  "IPAdapterUnifiedLoader.preset": "",
  "CheckpointLoaderSimple.ckpt_name": "checkpoints",
  "LoraLoader.lora_name": "loras",
  "VAELoader.vae_name": "vae",
};

export function modelCategoryForInput(inputName: string, classType?: string): string | undefined {
  if (classType) {
    const override = CLASS_INPUT_MODEL_DIRS[`${classType}.${inputName}`];
    if (override === "") return undefined;
    if (override) return override;
  }
  return INPUT_MODEL_DIRS[inputName];
}

/** Guess the ComfyUI models/<dir> a file belongs to from its name/context. */
export function inferModelCategory(filename: string, inputName?: string, classType?: string): string {
  const fromInput = inputName ? modelCategoryForInput(inputName, classType) : undefined;
  if (fromInput) return fromInput;
  const name = filename.toLowerCase();
  if (/ip[-_]?adapter/.test(name)) return "ipadapter";
  if (/clip[_ -]?vision|sigclip/.test(name)) return "clip_vision";
  if (/insightface|buffalo_l/.test(name)) return "insightface";
  if (/lora/.test(name)) return "loras";
  if (/control|openpose|canny|depth|lineart|normalbae|scribble|segm|tile|softedge/.test(name)) return "controlnet";
  if (/(^|[^a-z])vae([^a-z]|$)/.test(name)) return "vae";
  if (/4x|upscale|esrgan|swinir|hat_|realgan|realesr/.test(name)) return "upscale_models";
  if (/clip|t5|umt5|text.?encoder|llava/.test(name)) return "clip";
  if (/flux|wan|hunyuan|ltx|unet|diffusion/.test(name)) return "unet";
  if (/embedding/.test(name)) return "embeddings";
  return "checkpoints";
}
