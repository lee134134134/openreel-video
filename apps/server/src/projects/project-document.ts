/**
 * Strict project document reader/validator/migrator.
 *
 * This is the single place that knows how a persisted OpenReel project JSON
 * document (wrapped `ProjectFile` or bare project) is versioned, migrated and
 * validated. Every issue carries a JSON path so callers (server CRUD, portable
 * edit import, diagnostics) can report exactly which field is broken instead
 * of treating corrupt data as a normal project.
 */

export const PROJECT_DOCUMENT_VERSION = "1.2.0";
export const PROJECT_DOCUMENT_MAX_BYTES = 20_000_000;

export interface ProjectDocumentIssue {
  path: string;
  code:
    | "invalid-json"
    | "unsupported-version"
    | "reader-incompatible"
    | "invalid-type"
    | "required"
    | "invalid-value"
    | "out-of-range"
    | "duplicate-id"
    | "unknown-reference"
    | "incompatible-track"
  message: string;
}

export interface ProjectDocumentValidation {
  valid: boolean;
  version?: string;
  errors: string[];
  issues: ProjectDocumentIssue[];
  warnings: string[];
  migrationsApplied: string[];
  document?: ProjectDocument;
}

export interface ProjectDocument {
  version: string;
  minimumReaderVersion?: string;
  capabilities?: readonly string[];
  project: Record<string, unknown>;
  [key: string]: unknown;
}

export class ProjectDocumentError extends Error {
  readonly issues: ProjectDocumentIssue[];
  constructor(message: string, issues: ProjectDocumentIssue[]) {
    super(message);
    this.name = "ProjectDocumentError";
    this.issues = issues;
  }
}

export interface ProjectDocumentParseOptions {
  /** Reject unknown top-level wrapper properties instead of keeping them. */
  maxBytes?: number;
  /** Label used in parse error messages (defaults to "Project JSON"). */
  label?: string;
}

export interface ProjectDocumentValidateOptions {
  /** Treat a top-level bare project (no `{version, project}` wrapper) as valid. */
  allowBareProject?: boolean;
}

const TRACK_TYPES = new Set(["video", "audio", "image", "text", "graphics"]);
const TRACK_ROLES = new Set(["general", "captions", "dialogue", "music", "effects", "ambience"]);
const MEDIA_TYPES = new Set(["video", "audio", "image"]);
const VIRTUAL_MEDIA_PREFIXES = ["text-", "shape-", "svg-", "sticker-", "motion-"];

type Reporter = (issue: ProjectDocumentIssue) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function add(report: Reporter, path: string, code: ProjectDocumentIssue["code"], message: string): void {
  report({ path, code, message });
}

function parseVersion(value: unknown): number[] | null {
  if (typeof value !== "string" || !/^\d+(?:\.\d+){0,2}$/.test(value)) return null;
  const parts = value.split(".").map((part) => Number.parseInt(part, 10));
  while (parts.length < 3) parts.push(0);
  return parts;
}

export function compareProjectVersions(left: string, right: string): number {
  const a = parseVersion(left) ?? [0, 0, 0];
  const b = parseVersion(right) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

interface ProjectDocumentMigration {
  readonly from: string;
  readonly to: string;
  readonly description: string;
  apply(document: ProjectDocument): void;
}

/**
 * Ordered backward migrations. Each migration only fills legacy shapes; it
 * never discards unknown fields or silently clamps invalid values (those are
 * still reported by the strict validator afterwards).
 */
export const PROJECT_DOCUMENT_MIGRATIONS: readonly ProjectDocumentMigration[] = [
  {
    from: "1.0.0",
    to: "1.1.0",
    description: "Move legacy project.assets into project.mediaLibrary.items; default missing transition lists",
    apply(document) {
      const project = document.project;
      if (Array.isArray(project.assets) && !project.mediaLibrary) {
        project.mediaLibrary = { items: project.assets };
        delete project.assets;
      }
      const timeline = project.timeline;
      if (isRecord(timeline) && Array.isArray(timeline.tracks)) {
        for (const track of timeline.tracks) {
          if (isRecord(track) && track.transitions === undefined) track.transitions = [];
        }
      }
    },
  },
  {
    from: "1.1.0",
    to: "1.2.0",
    description: "Normalize missing optional timeline arrays for the 1.2 reader",
    apply(document) {
      const timeline = document.project.timeline;
      if (isRecord(timeline)) {
        if (timeline.subtitles === undefined) timeline.subtitles = [];
        if (timeline.markers === undefined) timeline.markers = [];
        if (timeline.duration === undefined && Array.isArray(timeline.tracks)) {
          let duration = 0;
          for (const track of timeline.tracks) {
            if (!isRecord(track) || !Array.isArray(track.clips)) continue;
            for (const clip of track.clips) {
              if (!isRecord(clip)) continue;
              const start = typeof clip.startTime === "number" ? clip.startTime : 0;
              const length = typeof clip.duration === "number" ? clip.duration : 0;
              duration = Math.max(duration, start + Math.max(0, length));
            }
          }
          timeline.duration = duration;
        }
      }
    },
  },
];

function migrateDocument(document: ProjectDocument): string[] {
  const applied: string[] = [];
  let current = document.version;
  for (const migration of PROJECT_DOCUMENT_MIGRATIONS) {
    if (compareProjectVersions(current, migration.from) < 0) continue;
    if (compareProjectVersions(current, migration.to) >= 0) continue;
    migration.apply(document);
    applied.push(`${migration.from}->${migration.to}`);
    current = migration.to;
  }
  document.version = PROJECT_DOCUMENT_VERSION;
  return applied;
}

/** Locate the first JSON syntax error offset with a tiny recursive-descent scanner. */
function locateJsonSyntaxError(text: string): number | undefined {
  let index = 0;
  const fail = (offset = index): never => {
    throw { jsonOffset: offset };
  };
  const skip = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  };
  const parseString = () => {
    if (text[index] !== '"') fail();
    index += 1;
    while (index < text.length) {
      const ch = text[index];
      if (ch === "\"") {
        index += 1;
        return;
      }
      if (ch === "\\") {
        index += 1;
        const esc = text[index];
        if (esc === undefined) fail(index);
        if (esc === "u") {
          for (let n = 0; n < 4; n += 1) {
            index += 1;
            if (!/[0-9a-fA-F]/.test(text[index] ?? "")) fail(index);
          }
        } else if (!'"\\/bfnrt'.includes(esc)) {
          fail(index);
        }
        index += 1;
        continue;
      }
      if (ch < " ") fail(index);
      index += 1;
    }
    fail(index);
  };
  const parseNumber = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
    if (!match) {
      fail();
      return;
    }
    index += match[0].length;
  };
  const parseValue = (): void => {
    skip();
    const ch = text[index];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') return parseString();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return;
      }
    }
    fail();
  };
  const parseObject = () => {
    index += 1;
    skip();
    if (text[index] === "}") {
      index += 1;
      return;
    }
    while (true) {
      skip();
      parseString();
      skip();
      if (text[index] !== ":") fail();
      index += 1;
      parseValue();
      skip();
      if (text[index] === ",") {
        index += 1;
        continue;
      }
      if (text[index] === "}") {
        index += 1;
        return;
      }
      fail();
    }
  };
  const parseArray = () => {
    index += 1;
    skip();
    if (text[index] === "]") {
      index += 1;
      return;
    }
    while (true) {
      parseValue();
      skip();
      if (text[index] === ",") {
        index += 1;
        continue;
      }
      if (text[index] === "]") {
        index += 1;
        return;
      }
      fail();
    }
  };
  try {
    parseValue();
    skip();
    if (index < text.length) fail();
    return undefined;
  } catch (error) {
    if (error && typeof error === "object" && "jsonOffset" in error) {
      return Number((error as { jsonOffset: number }).jsonOffset);
    }
    return undefined;
  }
}

/** Parse JSON text and wrap syntax failures with line/column diagnostics. */
export function parseProjectDocumentJson<T = unknown>(json: string, options: ProjectDocumentParseOptions = {}): T {
  const label = options.label ?? "Project JSON";
  const maxBytes = options.maxBytes ?? PROJECT_DOCUMENT_MAX_BYTES;
  if (typeof json !== "string") {
    throw new ProjectDocumentError(`${label}: expected a JSON string`, [
      { path: "$", code: "invalid-json", message: "expected JSON text" },
    ]);
  }
  if (json.length > maxBytes) {
    const message = `${label} exceeds the ${Math.floor(maxBytes / 1_000_000)} MB limit`;
    throw new ProjectDocumentError(message, [{ path: "$", code: "invalid-json", message }]);
  }
  try {
    return JSON.parse(json) as T;
  } catch (error) {
    const raw = error instanceof Error ? error.message : "Parse error";
    const position = /position (\d+)/.exec(raw);
    const offset = position ? Number(position[1]) : locateJsonSyntaxError(json);
    let where = "";
    if (offset !== undefined) {
      const prefix = json.slice(0, offset);
      const lines = prefix.split("\n");
      where = ` (line ${lines.length}, column ${lines[lines.length - 1].length + 1})`;
    }
    const message = `${label} is not valid JSON${where}: ${raw}`;
    throw new ProjectDocumentError(message, [{ path: "$", code: "invalid-json", message }]);
  }
}

function resolveDocument(value: unknown, options: ProjectDocumentValidateOptions, report: Reporter): ProjectDocument | null {
  if (!isRecord(value)) {
    add(report, "$", "invalid-type", "document must be an object");
    return null;
  }
  const wrapped = "project" in value || "version" in value || "minimumReaderVersion" in value;
  if (!wrapped) {
    if (options.allowBareProject === false) {
      add(report, "$", "required", "missing project wrapper (version/project)");
      return null;
    }
    return {
      version: PROJECT_DOCUMENT_VERSION,
      project: value as Record<string, unknown>,
    };
  }
  const version = value.version;
  if (version === undefined) {
    add(report, "$.version", "required", "missing version field");
    return null;
  }
  if (parseVersion(version) === null) {
    add(report, "$.version", "invalid-value", `invalid version ${JSON.stringify(version)}`);
    return null;
  }
  const versionString = version as string;
  if (compareProjectVersions(versionString, PROJECT_DOCUMENT_VERSION) > 0) {
    add(report, "$.version", "unsupported-version", `unsupported project version ${versionString}; newest supported is ${PROJECT_DOCUMENT_VERSION}`);
    return null;
  }
  const minimum = value.minimumReaderVersion;
  if (minimum !== undefined) {
    if (typeof minimum !== "string" || parseVersion(minimum) === null) {
      add(report, "$.minimumReaderVersion", "invalid-value", "minimumReaderVersion must be a semantic version string");
    } else if (compareProjectVersions(minimum, PROJECT_DOCUMENT_VERSION) > 0) {
      add(report, "$.minimumReaderVersion", "reader-incompatible", `project requires reader ${minimum} or newer; current reader is ${PROJECT_DOCUMENT_VERSION}`);
    }
  }
  const capabilities = value.capabilities;
  if (capabilities !== undefined) {
    if (!Array.isArray(capabilities) || capabilities.some((item) => typeof item !== "string")) {
      add(report, "$.capabilities", "invalid-type", "capabilities must be an array of strings");
    }
  }
  if (!isRecord(value.project)) {
    add(report, "$.project", "required", "missing project object");
    return null;
  }
  return value as unknown as ProjectDocument;
}

function checkUniqueId(seen: Map<string, string>, id: string, path: string, report: Reporter): void {
  const previous = seen.get(id);
  if (previous) {
    add(report, path, "duplicate-id", `duplicate element ID "${id}" (first declared at ${previous})`);
  } else {
    seen.set(id, path);
  }
}

function requireString(record: Record<string, unknown>, key: string, path: string, report: Reporter): string | undefined {
  const value = record[key];
  if (value === undefined) {
    add(report, `${path}.${key}`, "required", `missing ${key}`);
    return undefined;
  }
  if (typeof value !== "string" || !value.length) {
    add(report, `${path}.${key}`, "invalid-type", `${key} must be a non-empty string`);
    return undefined;
  }
  return value;
}

function checkNumberField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  report: Reporter,
  options: { required?: boolean; min?: number; max?: number; exclusiveMin?: number } = {},
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    if (options.required) add(report, `${path}.${key}`, "required", `missing ${key}`);
    return undefined;
  }
  if (!isFiniteNumber(value)) {
    add(report, `${path}.${key}`, "invalid-type", `${key} must be a finite number`);
    return undefined;
  }
  if (options.exclusiveMin !== undefined && value <= options.exclusiveMin) {
    add(report, `${path}.${key}`, "out-of-range", `${key} must be > ${options.exclusiveMin}`);
    return value;
  }
  if (options.min !== undefined && value < options.min) {
    add(report, `${path}.${key}`, "out-of-range", `${key} must be >= ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    add(report, `${path}.${key}`, "out-of-range", `${key} must be <= ${options.max}`);
  }
  return value;
}

function checkObject(record: Record<string, unknown>, key: string, path: string, report: Reporter, required = true): Record<string, unknown> | undefined {
  const value = record[key];
  if (value === undefined) {
    if (required) add(report, `${path}.${key}`, "required", `missing ${key}`);
    return undefined;
  }
  if (!isRecord(value)) {
    add(report, `${path}.${key}`, "invalid-type", `${key} must be an object`);
    return undefined;
  }
  return value;
}

function checkArray(record: Record<string, unknown>, key: string, path: string, report: Reporter, required = true): unknown[] | undefined {
  const value = record[key];
  if (value === undefined) {
    if (required) add(report, `${path}.${key}`, "required", `missing ${key}`);
    return undefined;
  }
  if (!Array.isArray(value)) {
    add(report, `${path}.${key}`, "invalid-type", `${key} must be an array`);
    return undefined;
  }
  return value;
}

function validateProjectTtsState(
  project: Record<string, unknown>,
  root: string,
  report: Reporter,
): void {
  const aiStudio = checkObject(project, "aiStudio", root, report, false);
  if (!aiStudio) return;
  if (aiStudio.version !== 1) {
    add(report, `${root}.aiStudio.version`, "invalid-value", "aiStudio version must be 1");
  }
  const tts = checkObject(aiStudio, "tts", `${root}.aiStudio`, report, false);
  if (!tts) return;
  if (tts.version !== 1) {
    add(report, `${root}.aiStudio.tts.version`, "invalid-value", "TTS state version must be 1");
  }
  const segments = checkArray(tts, "segments", `${root}.aiStudio.tts`, report);
  segments?.forEach((value, index) => {
    const itemPath = `${root}.aiStudio.tts.segments[${index}]`;
    if (!isRecord(value)) {
      add(report, itemPath, "invalid-type", "TTS segment revision must be an object");
      return;
    }
    requireString(value, "segmentId", itemPath, report);
    requireString(value, "sourceRevision", itemPath, report);
    checkNumberField(value, "updatedAt", itemPath, report, { required: true, min: 0 });
    for (const key of ["currentTakeId", "acceptedTakeId"]) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key])) {
        add(report, `${itemPath}.${key}`, "invalid-type", `${key} must be a non-empty string`);
      }
    }
  });
  const takes = checkArray(tts, "takes", `${root}.aiStudio.tts`, report);
  takes?.forEach((value, index) => {
    const itemPath = `${root}.aiStudio.tts.takes[${index}]`;
    if (!isRecord(value)) {
      add(report, itemPath, "invalid-type", "TTS take must be an object");
      return;
    }
    for (const key of ["segmentId", "sourceRevision", "takeId", "jobId"]) {
      requireString(value, key, itemPath, report);
    }
    if (!["pending", "accepted", "rejected"].includes(String(value.reviewStatus))) {
      add(report, `${itemPath}.reviewStatus`, "invalid-value", "unsupported TTS review status");
    }
    for (const key of ["uploadId", "url"]) {
      if (value[key] !== undefined && typeof value[key] !== "string") {
        add(report, `${itemPath}.${key}`, "invalid-type", `${key} must be a string`);
      }
    }
    checkNumberField(value, "reviewedAt", itemPath, report, { min: 0 });
    checkNumberField(value, "durationSec", itemPath, report, { min: 0 });
  });
  const assets = checkArray(tts, "assets", `${root}.aiStudio.tts`, report);
  assets?.forEach((value, index) => {
    const itemPath = `${root}.aiStudio.tts.assets[${index}]`;
    if (!isRecord(value)) {
      add(report, itemPath, "invalid-type", "TTS asset manifest entry must be an object");
      return;
    }
    for (const key of ["assetId", "segmentId", "sourceRevision", "takeId", "jobId"]) {
      requireString(value, key, itemPath, report);
    }
    for (const key of ["uploadId", "mediaId", "mimeType"]) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key])) {
        add(report, `${itemPath}.${key}`, "invalid-type", `${key} must be a non-empty string`);
      }
    }
    if (value.sha256 !== undefined && (typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(value.sha256))) {
      add(report, `${itemPath}.sha256`, "invalid-value", "sha256 must be a 64-character hexadecimal digest");
    }
    checkNumberField(value, "byteSize", itemPath, report, { min: 0 });
    checkNumberField(value, "durationSec", itemPath, report, { min: 0 });
    checkNumberField(value, "updatedAt", itemPath, report, { required: true, min: 0 });
  });
}

function checkTransform(clip: Record<string, unknown>, path: string, report: Reporter): void {
  const transform = checkObject(clip, "transform", path, report);
  if (!transform) return;
  const transformPath = `${path}.transform`;
  for (const key of ["position", "scale", "anchor"]) {
    const point = checkObject(transform, key, transformPath, report);
    if (!point) continue;
    checkNumberField(point, "x", `${transformPath}.${key}`, report, { required: true });
    checkNumberField(point, "y", `${transformPath}.${key}`, report, { required: true });
  }
  checkNumberField(transform, "rotation", transformPath, report, { required: true });
  checkNumberField(transform, "opacity", transformPath, report, { required: true, min: 0, max: 1 });
}

function checkTimestamp(value: unknown, path: string, report: Reporter): number | undefined {
  if (!isFiniteNumber(value)) {
    add(report, path, "invalid-type", "expected a finite number of seconds");
    return undefined;
  }
  if (value < 0) {
    add(report, path, "out-of-range", "time must be >= 0");
  }
  return value;
}

function validateKeyframes(value: unknown[], path: string, seen: Map<string, string>, report: Reporter): void {
  value.forEach((raw, index) => {
    const kfPath = `${path}[${index}]`;
    if (!isRecord(raw)) {
      add(report, kfPath, "invalid-type", "keyframe must be an object");
      return;
    }
    const id = requireString(raw, "id", kfPath, report);
    if (id) checkUniqueId(seen, id, `${kfPath}.id`, report);
    requireString(raw, "property", kfPath, report);
    if (typeof raw.value !== "number" || !Number.isFinite(raw.value)) {
      add(report, `${kfPath}.value`, "invalid-type", "keyframe value must be a finite number");
    }
    if (raw.time !== undefined) checkTimestamp(raw.time, `${kfPath}.time`, report);
    if (raw.easing !== undefined && typeof raw.easing !== "string") {
      add(report, `${kfPath}.easing`, "invalid-type", "easing must be a string");
    }
  });
}

export function validateProjectDocument(value: unknown, options: ProjectDocumentValidateOptions = {}): ProjectDocumentValidation {
  const issues: ProjectDocumentIssue[] = [];
  const report: Reporter = (issue) => issues.push(issue);
  const warnings: string[] = [];
  const document = resolveDocument(value, options, report);
  if (!document) {
    return { valid: false, errors: issues.map(formatProjectDocumentIssue), issues, warnings, migrationsApplied: [] };
  }
  if (parseVersion(document.version) === null || compareProjectVersions(document.version, PROJECT_DOCUMENT_VERSION) > 0) {
    return { valid: false, errors: issues.map(formatProjectDocumentIssue), issues, warnings, migrationsApplied: [] };
  }
  let migrationsApplied: string[] = [];
  if (compareProjectVersions(document.version, PROJECT_DOCUMENT_VERSION) < 0) {
    const clone = JSON.parse(JSON.stringify(document)) as ProjectDocument;
    try {
      migrationsApplied = migrateDocument(clone);
      document.version = clone.version;
      document.project = clone.project;
      warnings.push(`Migrated project document (${migrationsApplied.join(", ")})`);
    } catch (error) {
      add(report, "$", "invalid-value", `migration failed: ${error instanceof Error ? error.message : String(error)}`);
      return { valid: false, errors: issues.map(formatProjectDocumentIssue), issues, warnings, migrationsApplied };
    }
  }

  const project = document.project;
  const root = "$.project";
  const seen = new Map<string, string>();
  validateProjectTtsState(project, root, report);

  requireString(project, "id", root, report);
  requireString(project, "name", root, report);
  for (const key of ["createdAt", "modifiedAt"]) {
    checkNumberField(project, key, root, report, { min: 0 });
  }

  const settings = checkObject(project, "settings", root, report);
  if (settings) {
    for (const key of ["width", "height"]) {
      checkNumberField(settings, key, `${root}.settings`, report, { required: true, min: 16, max: 16384 });
    }
    checkNumberField(settings, "frameRate", `${root}.settings`, report, { required: true, exclusiveMin: 0, max: 240 });
    checkNumberField(settings, "sampleRate", `${root}.settings`, report, { required: true, min: 8000, max: 192000 });
    checkNumberField(settings, "channels", `${root}.settings`, report, { required: true, min: 1, max: 8 });
  }

  const mediaIds = new Map<string, string>();
  const mediaLibrary = checkObject(project, "mediaLibrary", root, report);
  const mediaItems = mediaLibrary ? checkArray(mediaLibrary, "items", `${root}.mediaLibrary`, report) : undefined;
  if (mediaItems) {
    mediaItems.forEach((raw, index) => {
      const itemPath = `${root}.mediaLibrary.items[${index}]`;
      if (!isRecord(raw)) {
        add(report, itemPath, "invalid-type", "media item must be an object");
        return;
      }
      const id = requireString(raw, "id", itemPath, report);
      if (id) {
        checkUniqueId(seen, id, `${itemPath}.id`, report);
        mediaIds.set(id, itemPath);
      }
      requireString(raw, "name", itemPath, report);
      if (raw.type === undefined) add(report, `${itemPath}.type`, "required", "missing type");
      else if (typeof raw.type !== "string" || !MEDIA_TYPES.has(raw.type)) {
        add(report, `${itemPath}.type`, "invalid-value", `unsupported media type ${JSON.stringify(raw.type)}`);
      }
      const metadata = checkObject(raw, "metadata", itemPath, report);
      if (metadata) {
        checkNumberField(metadata, "duration", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.width !== undefined) checkNumberField(metadata, "width", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.height !== undefined) checkNumberField(metadata, "height", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.frameRate !== undefined) checkNumberField(metadata, "frameRate", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.sampleRate !== undefined) checkNumberField(metadata, "sampleRate", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.channels !== undefined) checkNumberField(metadata, "channels", `${itemPath}.metadata`, report, { min: 0 });
        if (metadata.fileSize !== undefined) checkNumberField(metadata, "fileSize", `${itemPath}.metadata`, report, { min: 0 });
      }
    });
  }

  const timeline = checkObject(project, "timeline", root, report);
  const textClipItems = Array.isArray(project.textClips) ? project.textClips : [];
  if (project.textClips !== undefined && !Array.isArray(project.textClips)) {
    add(report, `${root}.textClips`, "invalid-type", "textClips must be an array");
  }
  const trackIds = new Set<string>();
  if (timeline) {
    checkNumberField(timeline, "duration", `${root}.timeline`, report, { min: 0 });
    const subtitles = checkArray(timeline, "subtitles", `${root}.timeline`, report);
    subtitles?.forEach((raw, index) => {
      const subPath = `${root}.timeline.subtitles[${index}]`;
      if (!isRecord(raw)) {
        add(report, subPath, "invalid-type", "subtitle must be an object");
        return;
      }
      const id = requireString(raw, "id", subPath, report);
      if (id) checkUniqueId(seen, id, `${subPath}.id`, report);
      if (typeof raw.text !== "string") add(report, `${subPath}.text`, "invalid-type", "subtitle text must be a string");
      const start = checkTimestamp(raw.startTime, `${subPath}.startTime`, report);
      const end = checkTimestamp(raw.endTime, `${subPath}.endTime`, report);
      if (start !== undefined && end !== undefined && end <= start) {
        add(report, subPath, "out-of-range", "subtitle endTime must be after startTime");
      }
    });
    const markers = checkArray(timeline, "markers", `${root}.timeline`, report);
    markers?.forEach((raw, index) => {
      const markerPath = `${root}.timeline.markers[${index}]`;
      if (!isRecord(raw)) {
        add(report, markerPath, "invalid-type", "marker must be an object");
        return;
      }
      const id = requireString(raw, "id", markerPath, report);
      if (id) checkUniqueId(seen, id, `${markerPath}.id`, report);
      checkTimestamp(raw.time, `${markerPath}.time`, report);
      if (typeof raw.label !== "string") add(report, `${markerPath}.label`, "invalid-type", "marker label must be a string");
    });

    const tracks = checkArray(timeline, "tracks", `${root}.timeline`, report);
    tracks?.forEach((rawTrack, trackIndex) => {
      const trackPath = `${root}.timeline.tracks[${trackIndex}]`;
      if (!isRecord(rawTrack)) {
        add(report, trackPath, "invalid-type", "track must be an object");
        return;
      }
      const trackId = requireString(rawTrack, "id", trackPath, report);
      if (trackId) {
        checkUniqueId(seen, trackId, `${trackPath}.id`, report);
        trackIds.add(trackId);
      }
      requireString(rawTrack, "name", trackPath, report);
      if (rawTrack.type === undefined) add(report, `${trackPath}.type`, "required", "missing type");
      else if (typeof rawTrack.type !== "string" || !TRACK_TYPES.has(rawTrack.type)) {
        add(report, `${trackPath}.type`, "invalid-value", `unsupported track type ${JSON.stringify(rawTrack.type)}`);
      }
      if (rawTrack.mode !== undefined && rawTrack.mode !== "standard") {
        add(report, `${trackPath}.mode`, "invalid-value", `unsupported track mode ${JSON.stringify(rawTrack.mode)}`);
      }
      if (rawTrack.role !== undefined && (typeof rawTrack.role !== "string" || !TRACK_ROLES.has(rawTrack.role))) {
        add(report, `${trackPath}.role`, "invalid-value", `unsupported track role ${JSON.stringify(rawTrack.role)}`);
      }
      for (const key of ["locked", "hidden", "muted", "solo"]) {
        if (rawTrack[key] !== undefined && typeof rawTrack[key] !== "boolean") {
          add(report, `${trackPath}.${key}`, "invalid-type", `${key} must be a boolean`);
        }
      }
      const clips = checkArray(rawTrack, "clips", trackPath, report);
      const transitions = checkArray(rawTrack, "transitions", trackPath, report);
      const clipsById = new Map<string, Record<string, unknown>>();
      clips?.forEach((rawClip, clipIndex) => {
        const clipPath = `${trackPath}.clips[${clipIndex}]`;
        if (!isRecord(rawClip)) {
          add(report, clipPath, "invalid-type", "clip must be an object");
          return;
        }
        const clipId = requireString(rawClip, "id", clipPath, report);
        if (clipId) {
          checkUniqueId(seen, clipId, `${clipPath}.id`, report);
          clipsById.set(clipId, rawClip);
        }
        const mediaId = requireString(rawClip, "mediaId", clipPath, report);
        const clipTrackId = requireString(rawClip, "trackId", clipPath, report);
        if (clipTrackId !== undefined && trackId !== undefined && clipTrackId !== trackId) {
          add(report, `${clipPath}.trackId`, "unknown-reference", `clip trackId "${clipTrackId}" does not match containing track "${trackId}"`);
        }
        const startTime = checkNumberField(rawClip, "startTime", clipPath, report, { required: true, min: 0 });
        const duration = checkNumberField(rawClip, "duration", clipPath, report, { required: true, exclusiveMin: 0 });
        const inPoint = checkNumberField(rawClip, "inPoint", clipPath, report, { required: true, min: 0 });
        const outPoint = checkNumberField(rawClip, "outPoint", clipPath, report, { required: true, min: 0 });
        const speed = checkNumberField(rawClip, "speed", clipPath, report, { exclusiveMin: 0, max: 100 });
        if (rawClip.volume !== undefined) checkNumberField(rawClip, "volume", clipPath, report, { min: 0, max: 16 });
        if (rawClip.transform === undefined) add(report, `${clipPath}.transform`, "required", "missing transform");
        else checkTransform(rawClip, clipPath, report);
        if (rawClip.fade !== undefined) {
          const fade = checkObject(rawClip, "fade", clipPath, report, false);
          if (fade) {
            checkNumberField(fade, "fadeIn", `${clipPath}.fade`, report, { required: true, min: 0 });
            checkNumberField(fade, "fadeOut", `${clipPath}.fade`, report, { required: true, min: 0 });
          }
        }
        if (mediaId && !VIRTUAL_MEDIA_PREFIXES.some((prefix) => mediaId.startsWith(prefix)) && !mediaIds.has(mediaId)) {
          add(report, `${clipPath}.mediaId`, "unknown-reference", `clip references unknown media "${mediaId}"`);
        }
        const asset = mediaId ? mediaItems?.find((item) => isRecord(item) && item.id === mediaId) as Record<string, unknown> | undefined : undefined;
        if (asset) {
          if (rawTrack.mode !== "standard" && rawTrack.type !== asset.type && !(rawTrack.type === "video" && asset.type === "image")) {
            add(report, clipPath, "incompatible-track", `clip media type "${String(asset.type)}" cannot live on a "${String(rawTrack.type)}" track`);
          }
          const metadata = isRecord(asset.metadata) ? asset.metadata : undefined;
          if (asset.type !== "image" && inPoint !== undefined && outPoint !== undefined && outPoint <= inPoint) {
            add(report, `${clipPath}.outPoint`, "out-of-range", "outPoint must be greater than inPoint");
          }
          if (asset.type !== "image" && typeof metadata?.duration === "number" && outPoint !== undefined && outPoint > metadata.duration + 0.05) {
            add(report, `${clipPath}.outPoint`, "out-of-range", `outPoint ${outPoint} exceeds media duration ${metadata.duration}`);
          }
          if (asset.type !== "image" && inPoint !== undefined && outPoint !== undefined && duration !== undefined) {
            const expected = (outPoint - inPoint) / (speed ?? 1);
            if (Math.abs(duration - expected) > 0.05) {
              add(report, `${clipPath}.duration`, "invalid-value", `duration ${duration} does not match source range and speed (${expected})`);
            }
          }
        }
        if (startTime !== undefined && duration !== undefined && startTime + duration > (isFiniteNumber(timeline.duration) ? timeline.duration : Infinity) + 0.05) {
          add(report, `${clipPath}.duration`, "out-of-range", `clip ends after timeline duration (${startTime + duration} > ${String(timeline.duration)})`);
        }
        for (const listKey of ["effects", "audioEffects"]) {
          const list = rawClip[listKey];
          if (list === undefined) continue;
          if (!Array.isArray(list)) {
            add(report, `${clipPath}.${listKey}`, "invalid-type", `${listKey} must be an array`);
            continue;
          }
          list.forEach((effect, effectIndex) => {
            const effectPath = `${clipPath}.${listKey}[${effectIndex}]`;
            if (!isRecord(effect)) {
              add(report, effectPath, "invalid-type", "effect must be an object");
              return;
            }
            const effectId = requireString(effect, "id", effectPath, report);
            if (effectId) checkUniqueId(seen, effectId, `${effectPath}.id`, report);
            requireString(effect, "type", effectPath, report);
            if (effect.params !== undefined && !isRecord(effect.params)) {
              add(report, `${effectPath}.params`, "invalid-type", "effect params must be an object");
            }
          });
        }
        if (rawClip.keyframes !== undefined) {
          if (!Array.isArray(rawClip.keyframes)) add(report, `${clipPath}.keyframes`, "invalid-type", "keyframes must be an array");
          else validateKeyframes(rawClip.keyframes, `${clipPath}.keyframes`, seen, report);
        }
      });
      transitions?.forEach((rawTransition, transitionIndex) => {
        const transitionPath = `${trackPath}.transitions[${transitionIndex}]`;
        if (!isRecord(rawTransition)) {
          add(report, transitionPath, "invalid-type", "transition must be an object");
          return;
        }
        const id = requireString(rawTransition, "id", transitionPath, report);
        if (id) checkUniqueId(seen, id, `${transitionPath}.id`, report);
        requireString(rawTransition, "type", transitionPath, report);
        const clipAId = requireString(rawTransition, "clipAId", transitionPath, report);
        if (clipAId && !clipsById.has(clipAId)) {
          add(report, `${transitionPath}.clipAId`, "unknown-reference", `transition references missing clip "${clipAId}"`);
        }
        if (rawTransition.clipBId !== undefined) {
          if (typeof rawTransition.clipBId !== "string" || !clipsById.has(rawTransition.clipBId)) {
            add(report, `${transitionPath}.clipBId`, "unknown-reference", `transition references missing clip "${String(rawTransition.clipBId)}"`);
          }
        }
        const duration = checkNumberField(rawTransition, "duration", transitionPath, report, { required: true, exclusiveMin: 0 });
        const clipA = clipAId ? clipsById.get(clipAId) : undefined;
        if (clipA && duration !== undefined && typeof clipA.duration === "number" && duration > clipA.duration + 0.01) {
          add(report, `${transitionPath}.duration`, "out-of-range", "transition is longer than clip A");
        }
      });
    });
  }

  textClipItems.forEach((raw, index) => {
    const textPath = `${root}.textClips[${index}]`;
    if (!isRecord(raw)) {
      add(report, textPath, "invalid-type", "text clip must be an object");
      return;
    }
    const id = requireString(raw, "id", textPath, report);
    if (id) checkUniqueId(seen, id, `${textPath}.id`, report);
    const trackId = requireString(raw, "trackId", textPath, report);
    if (trackId && !trackIds.has(trackId)) {
      add(report, `${textPath}.trackId`, "unknown-reference", `text clip references missing track "${trackId}"`);
    }
    if (typeof raw.text !== "string") add(report, `${textPath}.text`, "invalid-type", "text clip text must be a string");
    checkNumberField(raw, "startTime", textPath, report, { required: true, min: 0 });
    checkNumberField(raw, "duration", textPath, report, { required: true, exclusiveMin: 0 });
    if (raw.transform !== undefined) checkTransform(raw, textPath, report);
    if (raw.keyframes !== undefined) {
      if (!Array.isArray(raw.keyframes)) add(report, `${textPath}.keyframes`, "invalid-type", "keyframes must be an array");
      else validateKeyframes(raw.keyframes, `${textPath}.keyframes`, seen, report);
    }
  });

  const valid = issues.length === 0;
  const result: ProjectDocumentValidation = {
    valid,
    version: document.version,
    errors: issues.map(formatProjectDocumentIssue),
    issues,
    warnings,
    migrationsApplied,
  };
  if (valid) result.document = document;
  return result;
}

export function formatProjectDocumentIssue(issue: ProjectDocumentIssue): string {
  return `${issue.path}: ${issue.message}`;
}

/** Parse JSON text and validate it in one step. Never throws for bad input. */
export function parseProjectDocument(input: string, options: ProjectDocumentParseOptions & ProjectDocumentValidateOptions = {}): ProjectDocumentValidation {
  try {
    const parsed = parseProjectDocumentJson<unknown>(input, options);
    return validateProjectDocument(parsed, options);
  } catch (error) {
    const issue: ProjectDocumentIssue = {
      path: "$",
      code: "invalid-json",
      message: error instanceof Error ? error.message : String(error),
    };
    return {
      valid: false,
      errors: [formatProjectDocumentIssue(issue)],
      issues: [issue],
      warnings: [],
      migrationsApplied: [],
    };
  }
}

export function assertProjectDocument(value: unknown, options: ProjectDocumentValidateOptions = {}): ProjectDocument {
  const result = validateProjectDocument(value, options);
  if (!result.valid || !result.document) {
    const message = `Invalid project document: ${result.errors.slice(0, 5).join("; ")}${result.errors.length > 5 ? ` (+${result.errors.length - 5} more)` : ""}`;
    throw new ProjectDocumentError(message, result.issues);
  }
  return result.document;
}
