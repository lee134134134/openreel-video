/**
 * Runtime skill loader for OpenCode project skills + AI FDE Hub routing.
 *
 * Discovery order:
 *   1. `.opencode/skills/<skill-id>/SKILL.md` (OpenCode V1 project skills)
 *   2. `skills/ai-fde-hub/<NN-name>/SKILL.md` (canonical AI_FDE_Hub_Skills copy)
 *   3. generated `PROJECT_SKILLS` from `@openreel/plugin-sdk` (offline fallback)
 *
 * Every file is validated (frontmatter name/description, body, duplicate ids)
 * and failures are reported instead of silently loading a broken skill.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  BUILTIN_SKILLS,
  PROJECT_SKILLS,
  SKILL_ROUTING_RULES,
  SKILL_WORKFLOWS,
  type SkillDefinition,
} from "@openreel/plugin-sdk";

export type SkillSourceKind = "opencode" | "canonical" | "generated" | "plugin";

export interface LoadedSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  /** Path relative to the project root, or generated marker. */
  readonly source: string;
  readonly sourceKind: SkillSourceKind;
}

export type SkillLoadIssueCode =
  | "unreadable"
  | "missing-frontmatter"
  | "invalid-name"
  | "name-mismatch"
  | "empty-description"
  | "empty-body"
  | "duplicate-skill"
  | "missing-in-opencode"
  | "generated-fallback"
  | "routing-fallback"
  | "routing-invalid";

export interface SkillLoadIssue {
  readonly code: SkillLoadIssueCode;
  readonly message: string;
  readonly file?: string;
}

export interface LoadedSkillWorkflow {
  readonly id: string;
  readonly label: string;
  readonly intents: readonly string[];
  readonly skills: readonly string[];
  readonly optionalSkills: readonly string[];
  readonly inputContract: readonly string[];
  readonly outputContract: readonly string[];
}

export interface SkillCatalog {
  readonly root: string;
  readonly source: "opencode" | "canonical" | "generated";
  readonly routingSource: "disk" | "generated";
  readonly skills: readonly LoadedSkill[];
  readonly workflows: readonly LoadedSkillWorkflow[];
  readonly errors: readonly SkillLoadIssue[];
  readonly warnings: readonly SkillLoadIssue[];
}

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface ParsedSkillFile {
  readonly name?: string;
  readonly description?: string;
  readonly prompt?: string;
}

function parseSkillFile(raw: string): ParsedSkillFile {
  const content = raw.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return {};
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!item) continue;
    meta[item[1]] = item[2].trim().replace(/^["']|["']$/g, "");
  }
  return {
    name: meta.name,
    description: meta.description,
    prompt: content.slice(match[0].length).trim(),
  };
}

export function findProjectRoot(start = process.cwd()): string {
  const override = process.env.OPENREEL_SKILLS_ROOT?.trim();
  if (override) return path.resolve(override);
  let directory = path.resolve(start);
  let fallback = directory;
  for (;;) {
    const routing = path.join(directory, "skills", "skill-routing.json");
    const opencode = path.join(directory, ".opencode");
    if (fs.existsSync(routing) && fs.existsSync(opencode)) return directory;
    if (fs.existsSync(path.join(directory, "skills", "ai-fde-hub"))) fallback = directory;
    const parent = path.dirname(directory);
    if (parent === directory) return fallback;
    directory = parent;
  }
}

interface PackResult {
  readonly skills: LoadedSkill[];
  readonly issues: SkillLoadIssue[];
  readonly exists: boolean;
}

function loadSkillDir(
  root: string,
  baseDir: string,
  sourceKind: Extract<SkillSourceKind, "opencode" | "canonical">,
  requireDirName: boolean,
): PackResult {
  const skills: LoadedSkill[] = [];
  const issues: SkillLoadIssue[] = [];
  if (!fs.existsSync(baseDir)) return { skills, issues, exists: false };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch (error) {
    issues.push({
      code: "unreadable",
      message: `无法读取技能目录 ${baseDir}: ${String((error as Error)?.message ?? error)}`,
      file: path.relative(root, baseDir),
    });
    return { skills, issues, exists: true };
  }

  const seen = new Set<string>();
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const file = path.join(baseDir, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const relative = path.relative(root, file).split(path.sep).join("/");
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      issues.push({
        code: "unreadable",
        message: `无法读取 ${relative}: ${String((error as Error)?.message ?? error)}`,
        file: relative,
      });
      continue;
    }
    const parsed = parseSkillFile(raw);
    if (!parsed.name || !parsed.description) {
      issues.push({ code: "missing-frontmatter", message: `${relative}: 缺少 name 或 description`, file: relative });
      continue;
    }
    if (!NAME_PATTERN.test(parsed.name)) {
      issues.push({ code: "invalid-name", message: `${relative}: 技能名 "${parsed.name}" 不符合 ^[a-z0-9]+(-[a-z0-9]+)*$`, file: relative });
      continue;
    }
    if (requireDirName && parsed.name !== entry.name) {
      issues.push({
        code: "name-mismatch",
        message: `${relative}: frontmatter name "${parsed.name}" 必须与目录名 "${entry.name}" 一致`,
        file: relative,
      });
      continue;
    }
    if (!parsed.description.trim()) {
      issues.push({ code: "empty-description", message: `${relative}: description 为空`, file: relative });
      continue;
    }
    if (!parsed.prompt) {
      issues.push({ code: "empty-body", message: `${relative}: 技能正文为空`, file: relative });
      continue;
    }
    if (seen.has(parsed.name)) {
      issues.push({ code: "duplicate-skill", message: `${relative}: 重复技能 "${parsed.name}"`, file: relative });
      continue;
    }
    seen.add(parsed.name);
    skills.push({
      id: parsed.name,
      name: parsed.name,
      description: parsed.description,
      prompt: parsed.prompt,
      source: relative,
      sourceKind,
    });
  }
  return { skills, issues, exists: true };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

function fallbackWorkflows(): LoadedSkillWorkflow[] {
  return SKILL_WORKFLOWS.map((workflow) => ({
    id: workflow.id,
    label: workflow.label,
    intents: [...workflow.intents],
    skills: [...workflow.skills],
    optionalSkills: [...workflow.optionalSkills],
    inputContract: [...workflow.inputContract],
    outputContract: [...workflow.outputContract],
  }));
}

function loadRouting(root: string): {
  workflows: LoadedSkillWorkflow[];
  source: "disk" | "generated";
  warnings: SkillLoadIssue[];
  errors: SkillLoadIssue[];
} {
  const file = path.join(root, "skills", "skill-routing.json");
  if (!fs.existsSync(file)) {
    return { workflows: fallbackWorkflows(), source: "generated", warnings: [], errors: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const workflowsRaw = raw.workflows;
    if (!workflowsRaw || typeof workflowsRaw !== "object" || Array.isArray(workflowsRaw)) {
      throw new Error("workflows 必须是对象");
    }
    const workflows: LoadedSkillWorkflow[] = [];
    for (const [id, value] of Object.entries(workflowsRaw)) {
      if (!value || typeof value !== "object") throw new Error(`workflow ${id} 必须是对象`);
      const item = value as Record<string, unknown>;
      const label = typeof item.label === "string" ? item.label.trim() : "";
      if (!label) throw new Error(`workflow ${id} 缺少 label`);
      const skills = stringArray(item.skills);
      if (!skills.length) throw new Error(`workflow ${id} 缺少 skills`);
      if (skills[0] !== SKILL_ROUTING_RULES.alwaysLoadFirst) {
        throw new Error(`workflow ${id} 必须先加载 ${SKILL_ROUTING_RULES.alwaysLoadFirst}`);
      }
      workflows.push({
        id,
        label,
        intents: stringArray(item.intents),
        skills,
        optionalSkills: stringArray(item.optionalSkills),
        inputContract: stringArray(item.inputContract),
        outputContract: stringArray(item.outputContract),
      });
    }
    if (!workflows.length) throw new Error("没有定义任何工作流");
    return { workflows, source: "disk", warnings: [], errors: [] };
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    return {
      workflows: fallbackWorkflows(),
      source: "generated",
      warnings: [{
        code: "routing-fallback",
        message: `skill-routing.json 无效，已使用内置路由表: ${message}`,
        file: "skills/skill-routing.json",
      }],
      errors: [],
    };
  }
}

function toGenerated(skill: SkillDefinition): LoadedSkill {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    prompt: skill.prompt,
    source: skill.source ?? "generated:skill-pack",
    sourceKind: "generated",
  };
}

/** Plugin-provided skills registered by PluginLoaderService (sourceKind "plugin"). */
const pluginSkillRegistry = new Map<string, { skills: LoadedSkill[]; warnings: SkillLoadIssue[] }>();

export function setPluginSkills(pluginId: string, skills: LoadedSkill[], warnings: SkillLoadIssue[] = []): void {
  pluginSkillRegistry.set(pluginId, { skills, warnings });
  clearSkillCatalogCache();
}

export function clearPluginSkills(pluginId?: string): void {
  if (pluginId) pluginSkillRegistry.delete(pluginId);
  else pluginSkillRegistry.clear();
  clearSkillCatalogCache();
}

export function getPluginSkills(): Array<{ pluginId: string; skill: LoadedSkill }> {
  const out: Array<{ pluginId: string; skill: LoadedSkill }> = [];
  for (const [pluginId, entry] of [...pluginSkillRegistry.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (const skill of entry.skills) out.push({ pluginId, skill });
  }
  return out;
}

/**
 * Parse a plugin's declared skills (`manifest.skills` or `skills/<name>/SKILL.md`).
 * Failures become warnings so one broken plugin skill never blocks plugin load.
 */
export function loadPluginSkillFiles(
  pluginDir: string,
  pluginId: string,
  declared?: string[],
): { skills: LoadedSkill[]; warnings: SkillLoadIssue[] } {
  const skills: LoadedSkill[] = [];
  const warnings: SkillLoadIssue[] = [];
  const files: Array<{ file: string; dirName?: string }> = [];

  if (declared && declared.length) {
    for (const entry of declared) {
      if (!isSafeRelativePath(entry)) {
        warnings.push({
          code: "unreadable",
          message: `插件 ${pluginId} 技能路径非法: ${String(entry)}`,
          file: `plugin:${pluginId}/${String(entry)}`,
        });
        continue;
      }
      const absolute = path.resolve(pluginDir, entry);
      if (!absolute.startsWith(path.resolve(pluginDir) + path.sep)) {
        warnings.push({
          code: "unreadable",
          message: `插件 ${pluginId} 技能路径越界: ${entry}`,
          file: `plugin:${pluginId}/${entry}`,
        });
        continue;
      }
      if (fs.existsSync(absolute) && fs.statSync(absolute).isDirectory()) {
        files.push({ file: path.join(absolute, "SKILL.md"), dirName: path.basename(absolute) });
      } else {
        files.push({ file: absolute });
      }
    }
  } else {
    const baseDir = path.join(pluginDir, "skills");
    if (!fs.existsSync(baseDir)) return { skills, warnings };
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (error) {
      warnings.push({
        code: "unreadable",
        message: `无法读取插件技能目录 ${baseDir}: ${String((error as Error)?.message ?? error)}`,
        file: `plugin:${pluginId}/skills`,
      });
      return { skills, warnings };
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      files.push({ file: path.join(baseDir, entry.name, "SKILL.md"), dirName: entry.name });
    }
  }

  const seen = new Set<string>();
  for (const { file, dirName } of files) {
    const relative = path.relative(pluginDir, file).split(path.sep).join("/");
    const source = `plugin:${pluginId}/${relative}`;
    if (!fs.existsSync(file)) {
      warnings.push({ code: "unreadable", message: `${source}: 技能文件不存在`, file: source });
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      warnings.push({ code: "unreadable", message: `${source}: ${String((error as Error)?.message ?? error)}`, file: source });
      continue;
    }
    const parsed = parseSkillFile(raw);
    if (!parsed.name || !parsed.description) {
      warnings.push({ code: "missing-frontmatter", message: `${source}: 缺少 name 或 description`, file: source });
      continue;
    }
    if (!NAME_PATTERN.test(parsed.name)) {
      warnings.push({ code: "invalid-name", message: `${source}: 技能名 "${parsed.name}" 不符合 ^[a-z0-9]+(-[a-z0-9]+)*$`, file: source });
      continue;
    }
    if (dirName && dirName !== parsed.name) {
      warnings.push({ code: "name-mismatch", message: `${source}: name "${parsed.name}" 必须与目录名 "${dirName}" 一致`, file: source });
      continue;
    }
    if (!parsed.description.trim()) {
      warnings.push({ code: "empty-description", message: `${source}: description 为空`, file: source });
      continue;
    }
    if (!parsed.prompt) {
      warnings.push({ code: "empty-body", message: `${source}: 技能正文为空`, file: source });
      continue;
    }
    if (seen.has(parsed.name)) {
      warnings.push({ code: "duplicate-skill", message: `${source}: 插件内重复技能 "${parsed.name}"`, file: source });
      continue;
    }
    seen.add(parsed.name);
    skills.push({
      id: parsed.name,
      name: parsed.name,
      description: parsed.description,
      prompt: parsed.prompt,
      source,
      sourceKind: "plugin",
    });
  }
  return { skills, warnings };
}

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.startsWith("/") || value.startsWith("\\") || /^[a-z]:/i.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

function buildCatalog(root: string): SkillCatalog {
  const errors: SkillLoadIssue[] = [];
  const warnings: SkillLoadIssue[] = [];
  const opencodeDir = path.join(root, ".opencode", "skills");
  const canonicalDir = path.join(root, "skills", "ai-fde-hub");

  const opencode = loadSkillDir(root, opencodeDir, "opencode", true);
  const canonical = loadSkillDir(root, canonicalDir, "canonical", false);
  errors.push(...opencode.issues);
  errors.push(...canonical.issues);

  const merged = new Map<string, LoadedSkill>();
  for (const skill of opencode.skills) {
    if (merged.has(skill.id)) {
      errors.push({ code: "duplicate-skill", message: `重复技能 "${skill.id}"`, file: skill.source });
      continue;
    }
    merged.set(skill.id, skill);
  }
  for (const skill of canonical.skills) {
    if (merged.has(skill.id)) continue;
    merged.set(skill.id, skill);
    if (opencode.exists) {
      warnings.push({
        code: "missing-in-opencode",
        message: `技能 "${skill.id}" 未同步到 .opencode/skills，已回退读取规范目录`,
        file: skill.source,
      });
    }
  }

  let source: SkillCatalog["source"];
  if (merged.size > 0) {
    source = opencode.skills.length > 0 ? "opencode" : "canonical";
  } else {
    source = "generated";
    for (const skill of PROJECT_SKILLS) merged.set(skill.id, toGenerated(skill));
    warnings.push({
      code: "generated-fallback",
      message: "未发现项目技能文件，已使用 plugin-sdk 内置的 AI FDE Hub 技能包",
    });
  }

  const routing = loadRouting(root);
  warnings.push(...routing.warnings);
  errors.push(...routing.errors);

  // Merge plugin-provided skills after project skills; failures stay warnings.
  for (const [pluginId, entry] of [...pluginSkillRegistry.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    warnings.push(...entry.warnings);
    for (const skill of entry.skills) {
      if (merged.has(skill.id)) {
        warnings.push({
          code: "duplicate-skill",
          message: `插件 ${pluginId} 技能 "${skill.id}" 与已有技能重名，已跳过`,
          file: skill.source,
        });
        continue;
      }
      merged.set(skill.id, skill);
    }
  }

  const known = new Set<string>([
    ...merged.keys(),
    ...BUILTIN_SKILLS.map((skill) => skill.id),
  ]);
  for (const workflow of routing.workflows) {
    for (const skillId of [...workflow.skills, ...workflow.optionalSkills]) {
      if (!known.has(skillId)) {
        errors.push({
          code: "routing-invalid",
          message: `workflow ${workflow.id} 引用了未知技能 "${skillId}"`,
          file: "skills/skill-routing.json",
        });
      }
    }
  }

  return {
    root,
    source,
    routingSource: routing.source,
    skills: [...merged.values()],
    workflows: routing.workflows,
    errors,
    warnings,
  };
}

let cache: { root: string; catalog: SkillCatalog } | undefined;

/** Load and cache the validated project skill catalogue. */
export function loadSkillCatalog(options: { root?: string; refresh?: boolean } = {}): SkillCatalog {
  const root = path.resolve(options.root ?? findProjectRoot());
  if (!options.refresh && cache?.root === root) return cache.catalog;
  const catalog = buildCatalog(root);
  cache = { root, catalog };
  return catalog;
}

export function clearSkillCatalogCache(): void {
  cache = undefined;
}
