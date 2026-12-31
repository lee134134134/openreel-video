import { Injectable } from "@nestjs/common";
import type { SkillInput, VideogenPlan } from "@openreel/plugin-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { resolveWorkflowSkills } from "../llm/workflow-skills";
import { StorageService } from "../storage/storage.service";
import { ScriptService } from "./script.service";
import { TALKING_HEAD_PERFORMANCE_POSITIVE } from "./prompting";

export interface LivePlanInput {
  /** Spoken script or markdown */
  text: string;
  /** Face/character reference image URL or local path */
  faceImage?: string;
  /** Recommended person preset id */
  person?: string;
  /** Outfit/style preset id */
  outfit?: string;
  /** Optional background/style */
  scene?: string;
  voiceId?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1";
  targetDurationSec?: number;
  /** Creative skills for the script/plan pass (口播 category + general). */
  skills?: SkillInput[];
}

export interface DigitalHumanPersona {
  label: string;
  name: string;
  appearance: string;
  voiceId?: string;
  scene?: string;
}

export interface DigitalHumanOutfit {
  label: string;
  prompt: string;
}

export interface DigitalHumanScene {
  label: string;
  prompt: string;
}

export interface DigitalHumanPresetsFile {
  version?: number;
  defaults?: { person?: string; outfit?: string; scene?: string };
  personas: Record<string, DigitalHumanPersona>;
  outfits: Record<string, DigitalHumanOutfit>;
  scenes: Record<string, DigitalHumanScene>;
}

export interface SavedReferenceFace {
  id: string;
  name: string;
  file: string;
  url: string;
  byteSize: number;
  createdAt: string;
}

const PRESET_FILENAME = "digital-human-presets.json";

/** Locate the JSON presets file (env `LIVE_PRESETS_JSON` wins over bundled config). */
export function resolvePresetsPath(): string {
  const envPath = String(process.env.LIVE_PRESETS_JSON ?? "").trim();
  const candidates = [
    envPath,
    path.resolve(process.cwd(), "config", PRESET_FILENAME),
    path.resolve(process.cwd(), "apps/server/config", PRESET_FILENAME),
    path.resolve(__dirname, "../../config", PRESET_FILENAME),
    path.resolve(__dirname, "../../../config", PRESET_FILENAME),
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`数字人预设配置不存在: ${PRESET_FILENAME}（可设置 LIVE_PRESETS_JSON 指定路径）`);
  return found;
}

export function loadDigitalHumanPresets(filePath = resolvePresetsPath()): DigitalHumanPresetsFile {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8")) as DigitalHumanPresetsFile;
  if (!parsed || typeof parsed !== "object" || !parsed.personas || !parsed.outfits || !parsed.scenes) {
    throw new Error(`数字人预设配置无效（需要 personas/outfits/scenes）: ${filePath}`);
  }
  return parsed;
}

@Injectable()
export class LiveService {
  private readonly presetsFile: DigitalHumanPresetsFile;

  constructor(
    private readonly scripts: ScriptService,
    private readonly storage: StorageService,
  ) {
    this.presetsFile = loadDigitalHumanPresets();
  }

  /** Public preset catalog surfaced to the digital-human studio UI. */
  presets(): {
    defaults: { person: string; outfit: string; scene: string };
    personas: Array<{ id: string; label: string; voiceId?: string; scene?: string }>;
    outfits: Array<{ id: string; label: string }>;
    scenes: Array<{ id: string; label: string }>;
  } {
    return {
      defaults: {
        person: this.resolveKey("person", this.presetsFile.personas),
        outfit: this.resolveKey("outfit", this.presetsFile.outfits),
        scene: this.resolveKey("scene", this.presetsFile.scenes),
      },
      personas: Object.entries(this.presetsFile.personas).map(([id, persona]) => ({
        id,
        label: persona.label ?? persona.name ?? id,
        voiceId: persona.voiceId,
        scene: persona.scene,
      })),
      outfits: Object.entries(this.presetsFile.outfits).map(([id, outfit]) => ({
        id,
        label: outfit.label ?? id,
      })),
      scenes: Object.entries(this.presetsFile.scenes).map(([id, scene]) => ({
        id,
        label: scene.label ?? id,
      })),
    };
  }

  private resolveKey(kind: "person" | "outfit" | "scene", map: Record<string, unknown>): string {
    const configured = this.presetsFile.defaults?.[kind];
    if (configured && map[configured]) return configured;
    return Object.keys(map)[0] ?? "";
  }

  persona(id?: string): DigitalHumanPersona {
    const key = id && this.presetsFile.personas[id] ? id : this.resolveKey("person", this.presetsFile.personas);
    const persona = this.presetsFile.personas[key];
    if (!persona) throw new Error("数字人预设配置缺少 personas");
    return persona;
  }

  outfitPrompt(id?: string): string {
    const key = id ? (this.presetsFile.outfits[id] ? id : undefined) : this.resolveKey("outfit", this.presetsFile.outfits);
    if (key) return this.presetsFile.outfits[key]?.prompt ?? key;
    return id ?? this.presetsFile.outfits[this.resolveKey("outfit", this.presetsFile.outfits)]?.prompt ?? "";
  }

  /** Accepts a scene preset id or a free-form prompt string. */
  scenePrompt(id?: string): string {
    const raw = String(id ?? "").trim();
    if (raw && this.presetsFile.scenes[raw]) return this.presetsFile.scenes[raw].prompt;
    if (raw) return raw;
    const fallbackKey = this.resolveKey("scene", this.presetsFile.scenes);
    return this.presetsFile.scenes[fallbackKey]?.prompt ?? "clean studio background, soft cinematic lighting";
  }

  private facesDir(): string {
    return path.join(path.dirname(this.storage.uploadDir()), "avatars", "faces");
  }

  private facesIndexPath(): string {
    return path.join(this.facesDir(), "index.json");
  }

  /** Saved reference faces (local disk under `<dataDir>/avatars/faces`). */
  listReferenceFaces(): SavedReferenceFace[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.facesIndexPath(), "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter(
        (item): item is SavedReferenceFace =>
          Boolean(item) &&
          typeof (item as SavedReferenceFace).file === "string" &&
          fs.existsSync(path.join(this.facesDir(), String((item as SavedReferenceFace).file))),
      );
    } catch {
      return [];
    }
  }

  private writeFacesIndex(faces: SavedReferenceFace[]): void {
    const dir = this.facesDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.facesIndexPath(), `${JSON.stringify(faces, null, 2)}\n`, "utf8");
  }

  /** Copy an uploaded/local reference face into the persistent avatar library. */
  saveReferenceFace(sourcePath: string, originalName?: string): SavedReferenceFace {
    const src = path.resolve(String(sourcePath ?? ""));
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
      throw new Error(`参考脸文件不存在: ${sourcePath}`);
    }
    const dir = this.facesDir();
    fs.mkdirSync(dir, { recursive: true });
    const bytes = fs.readFileSync(src);
    const id = createHash("sha1").update(bytes).digest("hex").slice(0, 12);
    const existing = this.listReferenceFaces().find((face) => face.id === id);
    if (existing && fs.existsSync(path.join(dir, existing.file))) return existing;
    const ext = path.extname(src).toLowerCase() || ".png";
    const rawName = String(originalName || path.basename(src));
    const baseName = path
      .basename(rawName, path.extname(rawName))
      .replace(/[^\w\u4e00-\u9fa5.-]+/g, "-")
      .slice(0, 60) || "face";
    const file = `${id}-${baseName}${ext}`;
    const dest = path.join(dir, file);
    if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
    const face: SavedReferenceFace = {
      id,
      name: rawName,
      file,
      url: `/api/files/avatars/faces/${encodeURIComponent(file)}`,
      byteSize: bytes.length,
      createdAt: new Date().toISOString(),
    };
    const faces = [...this.listReferenceFaces().filter((item) => item.id !== id), face];
    this.writeFacesIndex(faces.slice(-100));
    return face;
  }

  /** Resolve a face reference (upload URL, dataDir-relative path or local path). */
  resolveFacePath(value: string): string | null {
    const raw = String(value ?? "").trim();
    if (!raw) return null;
    const dataDir = path.dirname(this.storage.uploadDir());
    if (raw.startsWith("/api/files/")) return path.join(dataDir, raw.slice("/api/files/".length));
    if (raw.startsWith("uploads/") || raw.startsWith("avatars/")) return path.join(dataDir, raw);
    if (raw.startsWith("http://") || raw.startsWith("https://")) return null;
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }

  async buildPlan(input: LivePlanInput): Promise<VideogenPlan> {
    const persona = this.persona(input.person);
    const outfit = this.outfitPrompt(input.outfit);
    const scene = this.scenePrompt(input.scene ?? persona.scene).trim();
    let faceImage = input.faceImage;
    if (faceImage) {
      try {
        const local = this.resolveFacePath(faceImage);
        if (local && fs.existsSync(local)) faceImage = this.saveReferenceFace(local).url;
      } catch {
        // Preserve the original reference when persistence is not possible.
      }
    }
    const skills = resolveWorkflowSkills({
      workflow: "oral-presenter",
      skills: input.skills,
      text: input.text,
    }).skills;
    const base = await this.scripts.adaptArticle({
      article: input.text,
      title: "数字人口播",
      targetDurationSec: input.targetDurationSec ?? 30,
      aspectRatio: (input.aspectRatio ?? "9:16") as any,
      styleHint: `photoreal digital presenter, talking head, ${persona.appearance}, ${outfit}, ${scene}`,
      skills,
    });
    const plan = base.plan;
    // Inject the face reference and outfit into characters/scenes so cinematic adapter
    // keeps identity and applies outfit styling ("自动换头换衣服" via reference+prompt).
    const character = {
      id: "host",
      name: persona.name,
      appearance: `${faceImage ? "same person as reference face, " : ""}${persona.appearance}, ${outfit}, consistent identity, natural skin texture, realistic`,
      anchorPrompt: `portrait of the same host person, ${persona.appearance}, ${outfit}, ${scene}, front facing, photorealistic, large clear head framing with eyes and mouth fully visible, relaxed closed lips or slight closed-mouth smile, visible skin pores and fine flaws, matte skin, single motivated key light, focus on the eyes`,
    };
    plan.characters = [character, ...(plan.characters ?? []).filter(c => c.id !== 'host')].slice(0, 4);
    plan.scenes = plan.scenes.map((s, i) => ({
      ...s,
      characters: ["host"],
      shotRole: s.shotRole ?? "aroll",
      // Use shotSpec.referenceImage with referenceRole="character" so cinematic.adapter
      // treats the uploaded face as an identity reference (IPAdapter / img2img) rather
      // than a verbatim static keyframe that skips outfit/scene generation.
      referenceImage: undefined,
      shotSpec: {
        ...(s.shotSpec ?? {}),
        ...(faceImage ? { referenceImage: faceImage, referenceRole: "character" as const } : {}),
      },
      visualPrompt: `Photorealistic talking-head presenter video, same person as reference image, ${outfit}, ${scene}. ${s.visualPrompt || s.narration}. Natural speaking gestures, subtle head movement, eye contact, cinematic lighting. ${TALKING_HEAD_PERFORMANCE_POSITIVE}`,
      motion: s.motion || (i % 2 === 0 ? "zoom-in" : "dynamic"),
      requiresVideo: true,
    }));
    plan.options = {
      ...plan.options,
      title: plan.options.title || "数字人口播",
      aspectRatio: (input.aspectRatio ?? "9:16") as any,
      ttsVoiceId: input.voiceId || persona.voiceId || plan.options.ttsVoiceId,
    };
    return plan;
  }
}
