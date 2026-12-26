import * as fs from "node:fs";

export interface NodePack {
  name: string;
  repo: string;
  ref?: string;
  /** RegExp sources matched against ComfyUI class_type names. */
  patterns: string[];
  description?: string;
  source?: "builtin" | "registry-file" | "manager";
}

/**
 * Curated mapping of mainstream custom-node packs. Kept deliberately small:
 * every entry is a repo this project trusts enough to clone and pip-install.
 * Anything not listed is reported as unknown instead of being guessed.
 */
export const BUILTIN_NODE_PACKS: NodePack[] = [
  {
    name: "ComfyUI_IPAdapter_plus",
    repo: "https://github.com/cubiq/ComfyUI_IPAdapter_plus",
    patterns: ["^IPAdapter", "^IPAdapterUnifiedLoader", "^IPAdapterModelLoader", "^IPAdapterEncoder"],
    description: "角色一致性参考图（IP-Adapter）",
    source: "builtin",
  },
  {
    name: "ComfyUI-Impact-Pack",
    repo: "https://github.com/ltdrdata/ComfyUI-Impact-Pack",
    patterns: ["^Impact", "Detailer", "^SAMLoader", "^UltralyticsDetector", "^MMDet"],
    description: "局部重绘/细节修复/FaceDetailer",
    source: "builtin",
  },
  {
    name: "comfyui_controlnet_aux",
    repo: "https://github.com/Fannovel16/comfyui_controlnet_aux",
    patterns: ["Preprocessor", "^Canny$", "^OpenPose", "^DepthAnything", "^Zoe", "^LineArt", "^HED", "^Midas", "^MiDaS", "^Scribble", "^Tile"],
    description: "ControlNet 预处理器（Canny/OpenPose/Depth…）",
    source: "builtin",
  },
  {
    name: "ComfyUI-GGUF",
    repo: "https://github.com/city96/ComfyUI-GGUF",
    patterns: ["GGUF"],
    description: "GGUF 量化权重加载",
    source: "builtin",
  },
  {
    name: "ComfyUI-VideoHelperSuite",
    repo: "https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite",
    patterns: ["^VHS_"],
    description: "视频合成/帧序列",
    source: "builtin",
  },
  {
    name: "ComfyUI-AnimateDiff-Evolved",
    repo: "https://github.com/Kosinkadink/ComfyUI-AnimateDiff-Evolved",
    patterns: ["^ADE_", "AnimateDiff"],
    description: "AnimateDiff 运动模块",
    source: "builtin",
  },
  {
    name: "ComfyUI-WanVideoWrapper",
    repo: "https://github.com/kijai/ComfyUI-WanVideoWrapper",
    patterns: ["^WanVideo"],
    description: "Wan 视频节点封装",
    source: "builtin",
  },
  {
    name: "ComfyUI-LTXVideo",
    repo: "https://github.com/Lightricks/ComfyUI-LTXVideo",
    patterns: ["^LTXV"],
    description: "LTX-Video 节点",
    source: "builtin",
  },
  {
    name: "ComfyUI-Frame-Interpolation",
    repo: "https://github.com/Fannovel16/ComfyUI-Frame-Interpolation",
    patterns: ["^RIFE", "^FILM", "^GMFSS"],
    description: "视频补帧",
    source: "builtin",
  },
  {
    name: "ComfyUI-MuseTalk",
    repo: "https://github.com/chaojie/ComfyUI-MuseTalk",
    patterns: ["^MuseTalk", "^MuseTalkRun", "^MuseTalkCupAudio"],
    description: "MuseTalk 口型驱动（数字人对口型）",
    source: "builtin",
  },
  {
    name: "ComfyUI_wav2lip",
    repo: "https://github.com/ShmuelRonen/ComfyUI_wav2lip",
    patterns: ["^Wav2Lip", "Wav2Lip"],
    description: "Wav2Lip 口型同步（轻量）",
    source: "builtin",
  },
  {
    name: "ComfyUI-KJNodes",
    repo: "https://github.com/kijai/ComfyUI-KJNodes",
    patterns: ["KJNodes", "^GetNode", "^SetNode", "^ImageResizeKJ"],
    description: "Kijai 通用工具节点",
    source: "builtin",
  },
  {
    name: "ComfyUI-Advanced-ControlNet",
    repo: "https://github.com/Kosinkadink/ComfyUI-Advanced-ControlNet",
    patterns: ["^ACN_"],
    description: "高级 ControlNet 调度",
    source: "builtin",
  },
  {
    name: "ComfyUI-layerdiffuse",
    repo: "https://github.com/huchenlei/ComfyUI-layerdiffuse",
    patterns: ["^LayerDiffuse"],
    description: "图层扩散（透明图）",
    source: "builtin",
  },
  {
    name: "ComfyUI-Florence2",
    repo: "https://github.com/kijai/ComfyUI-Florence2",
    patterns: ["^Florence2"],
    description: "Florence2 视觉理解",
    source: "builtin",
  },
  {
    name: "ComfyUI-Manager",
    repo: "https://github.com/ltdrdata/ComfyUI-Manager",
    patterns: ["^Manager"],
    description: "节点/模型管理器（重启接口来源）",
    source: "builtin",
  },
  {
    name: "ComfyUI-kaola-IndexTTS2",
    repo: "https://github.com/kana112233/ComfyUI-kaola-IndexTTS2",
    patterns: ["^IndexTTS2"],
    description: "IndexTTS2 零样本配音/情感控制/SRT 多角色（M6 本地 TTS 编排）",
    source: "builtin",
  },
  {
    name: "IndexTTS2-PauseControl",
    repo: "https://github.com/lynx-gt/IndexTTS2-PauseControl",
    patterns: ["^IndexTTS2Pause", "^IndexTTS2.*Pause"],
    description: "IndexTTS2 停顿控制（可选）",
    source: "builtin",
  },
];

function compile(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

export function classTypeMatches(pack: NodePack, classType: string): boolean {
  return pack.patterns.some((pattern) => {
    const regex = compile(pattern);
    return regex ? regex.test(classType) : classType === pattern;
  });
}

export function findNodePack(classType: string, packs: NodePack[] = BUILTIN_NODE_PACKS): NodePack | undefined {
  return packs.find((pack) => classTypeMatches(pack, classType));
}

/** Merge the built-in table with an optional local JSON registry file. */
export function loadNodeRegistry(file?: string): NodePack[] {
  if (!file || !fs.existsSync(file)) return [...BUILTIN_NODE_PACKS];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [...BUILTIN_NODE_PACKS];
  }
  const items = Array.isArray(raw) ? raw : Array.isArray((raw as { packs?: unknown })?.packs) ? (raw as { packs: unknown[] }).packs : [];
  const extra: NodePack[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = String(record.name ?? "").trim();
    const repo = String(record.repo ?? "").trim();
    const patterns = Array.isArray(record.patterns) ? record.patterns.map(String).filter(Boolean) : [];
    if (!name || !repo || !patterns.length) continue;
    extra.push({
      name,
      repo,
      ref: String(record.ref ?? "").trim() || undefined,
      patterns,
      description: String(record.description ?? "").trim() || undefined,
      source: "registry-file",
    });
  }
  return [...BUILTIN_NODE_PACKS, ...extra];
}

/**
 * Convert ComfyUI-Manager's `extension-node-map.json`-style payload into packs.
 * Format: { "<repo url>": [ ["NodeA","NodeB"], { "title": "..." } ] }
 */
export function packsFromManagerMap(map: Record<string, unknown>): NodePack[] {
  const packs: NodePack[] = [];
  for (const [repo, value] of Object.entries(map)) {
    if (!/^https?:\/\//.test(repo)) continue;
    const tuple = Array.isArray(value) ? value : [];
    const classes = Array.isArray(tuple[0]) ? (tuple[0] as unknown[]).map(String).filter(Boolean) : [];
    if (!classes.length) continue;
    const meta = tuple[1] && typeof tuple[1] === "object" ? (tuple[1] as Record<string, unknown>) : {};
    const title = String(meta.title ?? "").trim();
    packs.push({
      name: title || repo.split("/").pop()?.replace(/\.git$/, "") || repo,
      repo,
      patterns: classes.map((name) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
      description: "ComfyUI-Manager 注册表",
      source: "manager",
    });
  }
  return packs;
}
