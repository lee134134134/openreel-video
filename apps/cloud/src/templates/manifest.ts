/**
 * Canonical template manifest + upload bundle validation.
 * Spec: docs/template-format.md (templates/<id>/manifest.json + preview.png + optional skills/).
 */

export const TEMPLATE_BUNDLE_FORMAT_VERSION = 1;
export const TEMPLATE_STATUSES = ["draft", "reviewed", "published"] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

export interface TemplateManifest {
  schemaVersion?: number;
  id: string;
  title: string;
  version: string;
  aspect: string;
  source: string;
  license: string;
  description?: string;
  category?: string;
  tags?: string[];
  author?: string;
  preview?: string | null;
  skills?: string[];
  createdAt?: string;
}

export interface TemplateBundlePreview {
  filename?: string;
  contentType: "image/png";
  base64: string;
}

export interface TemplateBundleSkill {
  path: string;
  content: string;
}

export interface TemplateBundle {
  formatVersion: number;
  manifest: TemplateManifest;
  template: Record<string, unknown>;
  preview?: TemplateBundlePreview | null;
  skills?: TemplateBundleSkill[];
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ASPECT_RE = /^\d+:\d+$/;
const SKILL_PATH_RE = /^skills\/[A-Za-z0-9._\-/]+\.md$/;

export function isValidTemplateId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 80 && SLUG_RE.test(id);
}

export function validateManifest(input: unknown): { ok: true; manifest: TemplateManifest } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "manifest must be an object" };
  }
  const raw = input as Record<string, unknown>;
  const id = raw.id;
  if (!isValidTemplateId(id)) return { ok: false, error: "manifest.id must match ^[a-z0-9][a-z0-9_-]*$" };
  if (id.startsWith("builtin-")) return { ok: false, error: "manifest.id cannot use the reserved builtin- prefix" };
  for (const field of ["title", "version", "source", "license"] as const) {
    if (typeof raw[field] !== "string" || !(raw[field] as string).trim()) {
      return { ok: false, error: `manifest.${field} is required` };
    }
  }
  if (typeof raw.aspect !== "string" || !ASPECT_RE.test(raw.aspect)) {
    return { ok: false, error: "manifest.aspect must look like 16:9, 9:16 or 1:1" };
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    return { ok: false, error: "manifest.schemaVersion must be 1" };
  }
  if (raw.tags !== undefined && (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== "string"))) {
    return { ok: false, error: "manifest.tags must be an array of strings" };
  }
  if (raw.skills !== undefined && (!Array.isArray(raw.skills) || raw.skills.some((path) => !isSkillPath(path)))) {
    return { ok: false, error: "manifest.skills must be an array of skills/<name>.md paths" };
  }
  if (raw.preview !== undefined && raw.preview !== null && typeof raw.preview !== "string") {
    return { ok: false, error: "manifest.preview must be a file name or null" };
  }
  const manifest: TemplateManifest = {
    schemaVersion: 1,
    id,
    title: raw.title as string,
    version: raw.version as string,
    aspect: raw.aspect,
    source: raw.source as string,
    license: raw.license as string,
    description: typeof raw.description === "string" ? raw.description : undefined,
    category: typeof raw.category === "string" ? raw.category : undefined,
    tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : undefined,
    author: typeof raw.author === "string" ? raw.author : undefined,
    preview: raw.preview === null ? null : typeof raw.preview === "string" ? raw.preview : undefined,
    skills: Array.isArray(raw.skills) ? (raw.skills as string[]) : undefined,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
  };
  return { ok: true, manifest };
}

export function isSkillPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 160 && SKILL_PATH_RE.test(path) && !path.includes("..");
}

export function validateTemplatePayload(input: unknown): { ok: true; template: Record<string, unknown> } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "template must be an object" };
  }
  const template = input as Record<string, unknown>;
  if (!isValidTemplateId(template.id)) return { ok: false, error: "template.id is required" };
  if (typeof template.name !== "string" || !template.name.trim()) return { ok: false, error: "template.name is required" };
  if (!template.timeline || typeof template.timeline !== "object" || Array.isArray(template.timeline)) {
    return { ok: false, error: "template.timeline is required" };
  }
  return { ok: true, template };
}

export function decodePreviewPreview(preview: unknown): { ok: true; bytes: Uint8Array | null } | { ok: false; error: string } {
  if (preview === undefined || preview === null) return { ok: true, bytes: null };
  if (typeof preview !== "object" || Array.isArray(preview)) return { ok: false, error: "preview must be an object" };
  const raw = preview as Record<string, unknown>;
  if (raw.contentType !== "image/png") return { ok: false, error: "preview.contentType must be image/png" };
  if (typeof raw.base64 !== "string" || !raw.base64.trim()) return { ok: false, error: "preview.base64 is required" };
  let bytes: Uint8Array;
  try {
    const binary = atob(raw.base64.replace(/\s+/g, ""));
    bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return { ok: false, error: "preview.base64 is not valid base64" };
  }
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return { ok: false, error: "preview must be a PNG image" };
  }
  if (bytes.length > 5 * 1024 * 1024) return { ok: false, error: "preview exceeds 5MB" };
  return { ok: true, bytes };
}

type NormalizedBundle =
  | { ok: false; error: string }
  | {
      ok: true;
      manifest: TemplateManifest;
      template: Record<string, unknown>;
      previewBytes: Uint8Array | null;
      skills: TemplateBundleSkill[];
      legacy: boolean;
    };

export function validateUploadBody(body: unknown): NormalizedBundle {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a template bundle object" };
  }
  const raw = body as Record<string, unknown>;
  const hasBundleShape = "manifest" in raw || "formatVersion" in raw || "preview" in raw || "skills" in raw;
  if (!hasBundleShape) {
    // Backwards compatibility: bare Template JSON uploads are normalized into a draft manifest.
    const legacy = validateTemplatePayload(raw);
    if (!legacy.ok) return { ok: false, error: `${legacy.error} (or provide {manifest, template})` };
    const settings = legacy.template.settings as { width?: number; height?: number } | undefined;
    const aspect = typeof settings?.width === "number" && typeof settings?.height === "number"
      ? aspectFromDimensions(settings.width, settings.height)
      : "16:9";
    const manifest: TemplateManifest = {
      schemaVersion: 1,
      id: legacy.template.id as string,
      title: String(legacy.template.name),
      version: typeof legacy.template.version === "string" ? legacy.template.version : "1.0.0",
      aspect,
      source: "legacy-upload",
      license: "unspecified",
      description: typeof legacy.template.description === "string" ? legacy.template.description : undefined,
      category: typeof legacy.template.category === "string" ? legacy.template.category : "custom",
      tags: Array.isArray(legacy.template.tags) ? (legacy.template.tags as string[]) : undefined,
      author: typeof legacy.template.author === "string" ? legacy.template.author : undefined,
      preview: null,
    };
    return { ok: true, manifest, template: legacy.template, previewBytes: null, skills: [], legacy: true };
  }

  if (raw.formatVersion !== undefined && raw.formatVersion !== TEMPLATE_BUNDLE_FORMAT_VERSION) {
    return { ok: false, error: `Unsupported formatVersion (expected ${TEMPLATE_BUNDLE_FORMAT_VERSION})` };
  }
  const manifestResult = validateManifest(raw.manifest);
  if (!manifestResult.ok) return { ok: false, error: manifestResult.error };
  const manifest = manifestResult.manifest;
  const templateResult = validateTemplatePayload(raw.template);
  if (!templateResult.ok) return { ok: false, error: templateResult.error };
  if (templateResult.template.id !== manifest.id) {
    return { ok: false, error: "template.id must match manifest.id" };
  }
  const previewResult = decodePreviewPreview(raw.preview);
  if (!previewResult.ok) return { ok: false, error: previewResult.error };
  if (manifest.preview && !previewResult.bytes) {
    return { ok: false, error: "manifest.preview is set but preview PNG payload is missing" };
  }
  const skills: TemplateBundleSkill[] = [];
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) return { ok: false, error: "skills must be an array" };
    for (const item of raw.skills) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: "invalid skill entry" };
      const entry = item as Record<string, unknown>;
      if (!isSkillPath(entry.path)) return { ok: false, error: `invalid skill path: ${String(entry.path)}` };
      if (typeof entry.content !== "string") return { ok: false, error: `skill content is required: ${entry.path}` };
      skills.push({ path: entry.path, content: entry.content });
    }
  }
  return { ok: true, manifest, template: templateResult.template, previewBytes: previewResult.bytes, skills, legacy: false };
}

export function aspectFromDimensions(width: number, height: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const divisor = gcd(w, h);
  return `${w / divisor}:${h / divisor}`;
}
