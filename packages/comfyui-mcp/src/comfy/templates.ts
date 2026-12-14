import * as fs from "node:fs";
import * as path from "node:path";
import { parseWorkflow, type WorkflowLike } from "./validate.ts";

export type WorkflowTemplate = Record<string, unknown>;
export type TemplateValues = Record<string, string | number | undefined>;

function tokenName(value: string): string | undefined {
  const match = value.match(/^__(.+)__$/);
  return match?.[1];
}

function fillValue(value: unknown, values: TemplateValues): unknown {
  if (typeof value === "string") {
    const exact = tokenName(value);
    if (exact !== undefined && values[exact] !== undefined) {
      const replacement = values[exact]!;
      // Keep numbers as numbers: ComfyUI rejects "24" where it expects 24.
      return typeof replacement === "number" ? replacement : replacement;
    }
    let next = value;
    for (const [key, replacement] of Object.entries(values)) {
      if (replacement === undefined) continue;
      next = next.split(`__${key}__`).join(String(replacement));
    }
    return next;
  }
  if (Array.isArray(value)) return value.map((item) => fillValue(item, values));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = fillValue(item, values);
    }
    return output;
  }
  return value;
}

/** Replace `__TOKEN__` placeholders; unknown tokens are left untouched on purpose. */
export function fillTemplate(template: WorkflowTemplate, values: TemplateValues): WorkflowTemplate {
  return fillValue(template, values) as WorkflowTemplate;
}

export interface LoadedTemplate {
  name: string;
  file: string;
  workflow: WorkflowTemplate;
}

/**
 * Optional `<template>.defaults.json` next to a template. Keeps graphs free of
 * magic tokens while still letting a small model omit obvious parameters.
 */
export function loadTemplateDefaults(file: string): TemplateValues {
  const defaultsFile = `${file.replace(/\.json$/i, "")}.defaults.json`;
  if (!fs.existsSync(defaultsFile)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(defaultsFile, "utf8")) as unknown;
    const values: TemplateValues = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "string" || typeof value === "number") values[key] = value;
      }
    }
    return values;
  } catch {
    return {};
  }
}

function readTemplateFile(file: string): WorkflowTemplate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`工作流模板不是合法 JSON（${file}）: ${String((error as Error)?.message ?? error)}`);
  }
  parseWorkflow(parsed);
  return parsed as WorkflowTemplate;
}

/** Resolve a template by absolute path, relative path or bare name in `dirs`. */
export function loadTemplate(nameOrPath: string, dirs: string[]): LoadedTemplate {
  const raw = String(nameOrPath ?? "").trim();
  if (!raw) throw new Error("模板名不能为空");
  const candidates: string[] = [];
  if (path.isAbsolute(raw) || raw.includes("/") || raw.includes("\\")) {
    candidates.push(path.resolve(raw));
    if (!raw.endsWith(".json")) candidates.push(path.resolve(`${raw}.json`));
  } else {
    for (const dir of dirs) {
      candidates.push(path.join(dir, raw.endsWith(".json") ? raw : `${raw}.json`));
      candidates.push(path.join(dir, raw));
    }
  }
  const file = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  if (!file) {
    throw new Error(`找不到工作流模板 "${raw}"。已查找: ${candidates.slice(0, 8).join(", ")}`);
  }
  return {
    name: path.basename(file, path.extname(file)),
    file,
    workflow: readTemplateFile(file),
  };
}

export function listTemplates(dirs: string[]): Array<{ name: string; file: string }> {
  const seen = new Map<string, string>();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "index.json") continue;
      const name = path.basename(entry.name, ".json");
      if (!seen.has(name)) seen.set(name, path.join(dir, entry.name));
    }
  }
  return [...seen.entries()].map(([name, file]) => ({ name, file })).sort((a, b) => a.name.localeCompare(b.name));
}

export function sanitizeTemplateName(name: string): string {
  const cleaned = String(name ?? "")
    .trim()
    .replace(/\.json$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith(".")) {
    throw new Error(`非法模板名 "${name}"：只允许字母、数字、点、下划线和连字符`);
  }
  return cleaned;
}

function assertExecutableWorkflow(raw: unknown): WorkflowLike {
  const workflow = parseWorkflow(raw);
  const entries = Object.entries(workflow);
  if (!entries.length) throw new Error("工作流为空");
  for (const [nodeId, node] of entries) {
    if (!node || typeof node !== "object") throw new Error(`节点 ${nodeId} 不是对象`);
    if (!String(node.class_type ?? "").trim()) throw new Error(`节点 ${nodeId} 缺少 class_type`);
    if (node.inputs !== undefined && (typeof node.inputs !== "object" || Array.isArray(node.inputs))) {
      throw new Error(`节点 ${nodeId}.inputs 必须是对象`);
    }
  }
  return workflow;
}

export interface SkillWorkflowMeta {
  name: string;
  description: string;
  tags: string[];
  file: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveSkillWorkflowInput {
  skillDir: string;
  name: string;
  description: string;
  workflow: unknown;
  tags?: string[];
  overwrite?: boolean;
}

export interface SaveSkillWorkflowResult {
  name: string;
  file: string;
  indexFile: string;
  overwritten: boolean;
}

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, content, "utf8");
  fs.renameSync(temp, file);
}

function readIndex(indexFile: string): SkillWorkflowMeta[] {
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is SkillWorkflowMeta =>
      Boolean(item) && typeof item === "object" && typeof (item as SkillWorkflowMeta).name === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Persist a workflow that actually rendered successfully as a reusable skill
 * template ("越用越聪明"). The index carries the scenario description so the
 * next run can pick a template from the description alone.
 */
export function saveSkillWorkflow(input: SaveSkillWorkflowInput): SaveSkillWorkflowResult {
  const name = sanitizeTemplateName(input.name);
  const description = String(input.description ?? "").trim();
  if (!description) throw new Error("必须写明适用场景（description），否则下次无法检索");
  const workflow = assertExecutableWorkflow(input.workflow);

  const workflowsDir = path.join(input.skillDir, "workflows");
  const file = path.join(workflowsDir, `${name}.json`);
  const indexFile = path.join(workflowsDir, "index.json");
  const exists = fs.existsSync(file);
  if (exists && !input.overwrite) throw new Error(`模板 ${name} 已存在（传 overwrite=true 覆盖）`);

  writeAtomic(file, `${JSON.stringify(workflow, null, 2)}\n`);
  const index = readIndex(indexFile).filter((item) => item.name !== name);
  const now = new Date().toISOString();
  const previous = readIndex(indexFile).find((item) => item.name === name);
  index.push({
    name,
    description,
    tags: (input.tags ?? []).map(String).filter(Boolean),
    file: `workflows/${name}.json`,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  });
  index.sort((a, b) => a.name.localeCompare(b.name));
  writeAtomic(indexFile, `${JSON.stringify(index, null, 2)}\n`);
  return { name, file, indexFile, overwritten: exists };
}
