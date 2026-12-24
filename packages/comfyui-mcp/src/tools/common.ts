import * as fs from "node:fs";
import * as path from "node:path";
import type { ComfyMcpConfig } from "../config.ts";
import { fillTemplate, loadTemplate, loadTemplateDefaults, type TemplateValues, type WorkflowTemplate } from "../comfy/templates.ts";
import { parseWorkflow, type WorkflowLike } from "../comfy/validate.ts";
import type { ComfyHttpClient } from "../comfy/client.ts";
import type { Logger } from "../util/log.ts";
import type { ModelSourceSpec } from "../comfy/downloader.ts";
import { isRecord } from "../mcp/protocol.ts";
import { obj, str } from "../util/json.ts";

export interface ToolDeps {
  config: ComfyMcpConfig;
  client: ComfyHttpClient;
  log: Logger;
}

export function templateDirs(config: ComfyMcpConfig): string[] {
  return [...new Set([config.workflowDir, path.join(config.skillDir, "workflows")])];
}

export interface TemplateAvailability {
  status?: string;
  reason?: string;
  requires?: string[];
}

/** Read the availability metadata for a template from `workflows/index.json`. */
export function loadTemplateAvailability(templateName: string | undefined, dirs: string[]): TemplateAvailability | undefined {
  if (!templateName) return undefined;
  for (const dir of dirs) {
    const file = path.join(dir, "index.json");
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      const entries = Array.isArray(raw) ? raw : [];
      const found = entries.find(
        (entry) => isRecord(entry) && entry.name === templateName,
      ) as Record<string, unknown> | undefined;
      if (found && isRecord(found.availability)) {
        const availability = found.availability;
        return {
          status: typeof availability.status === "string" ? availability.status : undefined,
          reason: typeof availability.reason === "string" ? availability.reason : undefined,
          requires: Array.isArray(availability.requires)
            ? availability.requires.filter((item): item is string => typeof item === "string")
            : undefined,
        };
      }
    } catch {
      /* index.json is optional metadata */
    }
  }
  return undefined;
}

export function templateValues(raw: unknown): TemplateValues {
  const values: TemplateValues = {};
  for (const [key, value] of Object.entries(obj(raw))) {
    if (typeof value === "string" || typeof value === "number") values[key] = value;
  }
  return values;
}

export interface ResolvedWorkflow {
  workflow: WorkflowLike;
  params: TemplateValues;
  defaults?: TemplateValues;
  template?: string;
  file?: string;
}

/** `workflow` (object/JSON string) or `template` (saved name) plus `params`. */
export function resolveWorkflowArgument(args: Record<string, unknown>, config: ComfyMcpConfig): ResolvedWorkflow {
  const params = templateValues(args.params);
  if (str(args.template)) {
    const loaded = loadTemplate(str(args.template), templateDirs(config));
    const defaults = loadTemplateDefaults(loaded.file);
    const merged = { ...defaults, ...params };
    return {
      workflow: fillTemplate(loaded.workflow, merged) as WorkflowLike,
      params: merged,
      defaults,
      template: loaded.name,
      file: loaded.file,
    };
  }
  if (args.workflow !== undefined) {
    const parsed = parseWorkflow(args.workflow);
    return { workflow: fillTemplate(parsed as WorkflowTemplate, params) as WorkflowLike, params };
  }
  throw new Error("需要 workflow（API 格式对象/JSON 字符串）或 template（已保存模板名）");
}

export function loadModelSources(config: ComfyMcpConfig): ModelSourceSpec[] {
  if (!config.modelSourcesFile || !fs.existsSync(config.modelSourcesFile)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(config.modelSourcesFile, "utf8"));
  } catch {
    return [];
  }
  const items = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.models) ? raw.models : [];
  const sources: ModelSourceSpec[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const filename = str(item.filename);
    if (!filename) continue;
    sources.push({
      filename,
      url: str(item.url) || undefined,
      hfRepo: str(item.hfRepo) || str(item.hf_repo) || undefined,
      directory: str(item.directory) || undefined,
      sha256: str(item.sha256) || undefined,
      sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : undefined,
    });
  }
  return sources;
}

export function findModelSource(sources: ModelSourceSpec[], filename: string): ModelSourceSpec | undefined {
  const base = path.posix.basename(filename.replace(/\\/g, "/"));
  return sources.find((source) => source.filename === filename)
    ?? sources.find((source) => path.posix.basename(source.filename.replace(/\\/g, "/")) === base);
}

export function canWrite(dir: string | undefined): boolean {
  if (!dir) return false;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when `target` (or its nearest existing parent) is writable. */
export function canWritePath(target: string | undefined): boolean {
  if (!target) return false;
  let dir = path.resolve(target);
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return canWrite(dir);
}

export function safeOutputName(name: string): string {
  const cleaned = String(name ?? "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "comfy";
}

export function dirExists(dir: string | undefined): boolean {
  return Boolean(dir) && fs.existsSync(dir!);
}
