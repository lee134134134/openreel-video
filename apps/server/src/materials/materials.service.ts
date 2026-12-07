import { Injectable } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { SettingsService } from "../config/settings.module";

export type MaterialKind = "video" | "image" | "audio";

export interface MaterialItem {
  id: string;
  kind: MaterialKind;
  name: string;
  filename: string;
  absPath: string;
  url: string; // /api/files/materials/<file>
  size: number;
  ext: string;
  tags: string[];
  source?: string;
  createdAt: string;
}

const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg"]);

function kindFor(file: string): MaterialKind | null {
  const ext = path.extname(file).toLowerCase();
  if (VIDEO_EXT.has(ext)) return "video";
  if (IMAGE_EXT.has(ext)) return "image";
  if (AUDIO_EXT.has(ext)) return "audio";
  return null;
}

function safeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 120) || "material";
}

@Injectable()
export class MaterialsService {
  constructor(private readonly settings: SettingsService) {}

  dir(): string {
    return path.join(this.settings.settings.dataDir, "materials");
  }

  ensure(): string {
    const dir = this.dir();
    fs.mkdirSync(dir, { recursive: true });
    for (const k of ["video", "image", "audio"]) fs.mkdirSync(path.join(dir, k), { recursive: true });
    return dir;
  }

  private manifestPath(): string {
    return path.join(this.ensure(), "manifest.json");
  }

  private readManifest(): Record<string, { tags?: string[]; source?: string; name?: string }> {
    try {
      const p = this.manifestPath();
      if (!fs.existsSync(p)) return {};
      return JSON.parse(fs.readFileSync(p, "utf-8")) as any;
    } catch {
      return {};
    }
  }

  private writeManifest(data: Record<string, { tags?: string[]; source?: string; name?: string }>): void {
    fs.writeFileSync(this.manifestPath(), JSON.stringify(data, null, 2), "utf-8");
  }

  list(kind?: MaterialKind): MaterialItem[] {
    const root = this.ensure();
    const manifest = this.readManifest();
    const kinds: MaterialKind[] = kind ? [kind] : ["video", "image", "audio"];
    const items: MaterialItem[] = [];
    for (const k of kinds) {
      const dir = path.join(root, k);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const abs = path.join(dir, name);
        let st: fs.Stats;
        try { st = fs.statSync(abs); } catch { continue; }
        if (!st.isFile()) continue;
        const detected = kindFor(name);
        if (detected !== k) continue;
        const rel = `${k}/${name}`;
        const meta = manifest[rel] ?? {};
        items.push({
          id: Buffer.from(rel).toString("base64url"),
          kind: k,
          name: meta.name || path.basename(name, path.extname(name)),
          filename: name,
          absPath: abs,
          url: `/api/files/materials/${k}/${encodeURIComponent(name)}`,
          size: st.size,
          ext: path.extname(name).toLowerCase(),
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          source: meta.source,
          createdAt: st.mtime.toISOString(),
        });
      }
    }
    items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return items;
  }

  resolve(relPath: string): string | null {
    const root = this.ensure();
    const abs = path.resolve(path.join(root, relPath));
    const base = path.resolve(root + path.sep);
    if (!abs.startsWith(base)) return null;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return abs;
  }

  importFile(sourcePath: string, kind?: MaterialKind, name?: string, tags: string[] = [], source?: string): MaterialItem {
    const src = path.resolve(sourcePath);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error(`文件不存在: ${src}`);
    const detected = kindFor(src);
    const k = kind ?? detected;
    if (!k) throw new Error("无法识别素材类型（支持 mp4/mov/webm/mkv/png/jpg/webp/mp3/wav/m4a）");
    const root = this.ensure();
    const ext = path.extname(src).toLowerCase() || (k === "video" ? ".mp4" : k === "image" ? ".png" : ".mp3");
    const base = safeName(name || path.basename(src, path.extname(src)));
    let filename = `${base}${ext}`;
    let dest = path.join(root, k, filename);
    let i = 1;
    while (fs.existsSync(dest)) { filename = `${base}-${i++}${ext}`; dest = path.join(root, k, filename); }
    fs.copyFileSync(src, dest);
    const rel = `${k}/${filename}`;
    const manifest = this.readManifest();
    manifest[rel] = { tags, source: source || "local-import", name: name || base };
    this.writeManifest(manifest);
    return this.list(k).find((m) => m.filename === filename)!;
  }

  /** Register a file already placed inside materials dir (used by download scripts). */
  register(rel: string, meta: { tags?: string[]; source?: string; name?: string }): void {
    const manifest = this.readManifest();
    manifest[rel] = { ...(manifest[rel] ?? {}), ...meta };
    this.writeManifest(manifest);
  }

  scan(): { count: number } {
    // Listing rebuilds view from filesystem; manifest is preserved.
    const items = this.list();
    return { count: items.length };
  }
}
