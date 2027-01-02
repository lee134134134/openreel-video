#!/usr/bin/env node
/**
 * Sync the project skill pack into OpenCode's project skill directory and
 * generate the runtime skill/workflow registry used by @openreel/plugin-sdk.
 *
 * Canonical sources:
 *   - skills/ai-fde-hub/<NN-name>/SKILL.md (verbatim copy of AI_FDE_Hub_Skills)
 *   - skills/{editing,subtitle,render,publish,digital-human-real,documentary-real-video}/SKILL.md (native project skills)
 *   - skills/skill-routing.json (workflow → ordered skills + contracts)
 *
 * Generated outputs:
 *   - .opencode/skills/<skill-name>/SKILL.md (OpenCode V1 project skills)
 *   - packages/plugin-sdk/src/skill-pack.generated.ts (browser-safe runtime)
 *
 * Usage:
 *   node scripts/sync-agent-skills.mjs          # write .opencode/skills + registry
 *   node scripts/sync-agent-skills.mjs --check  # validate and fail if out of sync
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = path.join(ROOT, "skills", "ai-fde-hub");
const NATIVE_SKILL_DIRS = ["editing", "subtitle", "render", "publish", "digital-human-real", "documentary-real-video"];
const TARGET_DIR = path.join(ROOT, ".opencode", "skills");
const ROUTING_FILE = path.join(ROOT, "skills", "skill-routing.json");
const OPENCODE_CONFIG = path.join(ROOT, "opencode.json");
const GENERATED_FILE = path.join(ROOT, "packages", "plugin-sdk", "src", "skill-pack.generated.ts");
const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const checkOnly = process.argv.includes("--check");

function splitFrontmatter(text, label) {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    throw new Error(`${label}: missing YAML frontmatter`);
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) throw new Error(`${label}: unterminated YAML frontmatter`);
  const block = text.slice(4, end);
  const rest = text.slice(end + 4).replace(/^\r?\n/, "");
  const meta = {};
  for (const line of block.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    meta[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: rest.trim() };
}

async function collectSkillFile(sourceFile, skills, options = {}) {
  const label = path.relative(ROOT, sourceFile).split(path.sep).join("/");
  const content = await readFile(sourceFile, "utf8");
  const { meta, body } = splitFrontmatter(content, label);
  const name = meta.name;
  if (!name) throw new Error(`${label}: missing frontmatter name`);
  if (!NAME_PATTERN.test(name)) throw new Error(`${label}: invalid skill name "${name}"`);
  if (!meta.description) throw new Error(`${label}: missing frontmatter description`);
  if (options.expectedName && name !== options.expectedName) {
    throw new Error(`${label}: frontmatter name "${name}" must match directory "${options.expectedName}"`);
  }
  if (skills.some((skill) => skill.name === name)) throw new Error(`duplicate skill name "${name}"`);
  if (!body) throw new Error(`${label}: empty skill body`);
  skills.push({
    id: name,
    name,
    description: meta.description,
    prompt: body,
    source: label,
    content,
    sourceFile,
  });
}

async function collectSkills() {
  const skills = [];
  const entries = await readdir(SOURCE_DIR, { withFileTypes: true });
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const sourceFile = path.join(SOURCE_DIR, entry.name, "SKILL.md");
    try {
      await collectSkillFile(sourceFile, skills);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
  }
  for (const dir of NATIVE_SKILL_DIRS) {
    const sourceFile = path.join(ROOT, "skills", dir, "SKILL.md");
    try {
      await collectSkillFile(sourceFile, skills, { expectedName: dir });
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`missing native project skill: ${path.relative(ROOT, sourceFile)}`);
      }
      throw error;
    }
  }
  if (skills.length === 0) throw new Error(`No skills found under ${path.relative(ROOT, SOURCE_DIR)}`);
  return skills;
}

async function readJson(file, label) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`${label}: file not found (${path.relative(ROOT, file)})`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label}: invalid JSON (${error.message})`);
  }
}

async function builtinSkillIds() {
  try {
    const source = await readFile(path.join(ROOT, "packages", "plugin-sdk", "src", "skills.ts"), "utf8");
    const coreStart = source.indexOf("const CORE_BUILTIN_SKILLS");
    const combinedStart = source.indexOf("export const BUILTIN_SKILLS");
    const end = source.indexOf("export const DEFAULT_SKILL_IDS_BY_CATEGORY");
    const block = coreStart !== -1 && combinedStart > coreStart && end > combinedStart
      ? source.slice(coreStart, combinedStart)
      : source.slice(source.indexOf("BUILTIN_SKILLS"), end);
    return new Set([...block.matchAll(/\bid:\s*"([^"]+)"/g)].map((match) => match[1]));
  } catch {
    return new Set();
  }
}

function validateRouting(routing, skillIds, builtins, opencodeConfig) {
  const errors = [];
  const fail = (message) => errors.push(`routing: ${message}`);
  if (!routing || typeof routing !== "object") return ["routing: root must be an object"];
  if (routing.version !== 1) fail("version must be 1");
  const rules = routing.rules;
  if (!rules || typeof rules !== "object") fail("missing rules object");
  const workflows = routing.workflows;
  if (!workflows || typeof workflows !== "object" || Array.isArray(workflows)) {
    fail("workflows must be an object");
    return errors;
  }
  const known = new Set([...skillIds, ...builtins]);
  const referenced = new Set();
  const ids = Object.keys(workflows);
  if (ids.length === 0) fail("no workflows defined");
  for (const id of ids) {
    const workflow = workflows[id];
    if (!workflow || typeof workflow !== "object") {
      fail(`workflow ${id} must be an object`);
      continue;
    }
    if (typeof workflow.label !== "string" || !workflow.label.trim()) fail(`workflow ${id} missing label`);
    for (const field of ["skills", "optionalSkills", "inputContract", "outputContract"]) {
      const value = workflow[field];
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
        fail(`workflow ${id}.${field} must be an array of non-empty strings`);
      }
    }
    const intents = workflow.intents;
    if (!Array.isArray(intents) || intents.length === 0 || intents.some((item) => typeof item !== "string" || !item.trim())) {
      fail(`workflow ${id}.intents must be a non-empty string array`);
    }
    const skills = Array.isArray(workflow.skills) ? workflow.skills : [];
    const optional = Array.isArray(workflow.optionalSkills) ? workflow.optionalSkills : [];
    if (skills.length === 0) fail(`workflow ${id} must declare at least one skill`);
    if (new Set(skills).size !== skills.length) fail(`workflow ${id}.skills has duplicates`);
    if (new Set(optional).size !== optional.length) fail(`workflow ${id}.optionalSkills has duplicates`);
    if (optional.some((skill) => skills.includes(skill))) fail(`workflow ${id} lists a skill as both required and optional`);
    for (const skillId of [...skills, ...optional]) {
      referenced.add(skillId);
      if (!known.has(skillId)) fail(`workflow ${id} references unknown skill "${skillId}"`);
    }
    if (rules?.alwaysLoadFirst && skills[0] !== rules.alwaysLoadFirst) {
      fail(`workflow ${id}.skills must start with alwaysLoadFirst "${rules.alwaysLoadFirst}"`);
    }
  }
  for (const field of ["alwaysLoadFirst", "releaseGate", "technicalGate"]) {
    const value = rules?.[field];
    if (value && !known.has(value)) fail(`rules.${field} references unknown skill "${value}"`);
  }
  const whitelist = opencodeConfig?.agent?.["video-director"]?.permission?.skill;
  if (whitelist === "deny") {
    errors.push("opencode.json: video-director skill permission is deny");
  } else if (typeof whitelist === "string") {
    if (whitelist !== "allow") errors.push(`opencode.json: unexpected video-director skill permission "${whitelist}"`);
  } else if (!whitelist || typeof whitelist !== "object") {
    errors.push("opencode.json: missing agent.video-director.permission.skill whitelist");
  } else {
    for (const skillId of skillIds) {
      if (whitelist[skillId] !== "allow") {
        errors.push(`opencode.json: skill "${skillId}" is not allowed for video-director`);
      }
    }
    for (const skillId of referenced) {
      if (whitelist[skillId] !== "allow") {
        errors.push(`opencode.json: routed skill "${skillId}" is not allowed for video-director`);
      }
    }
  }
  return errors;
}

function renderGenerated(skills, routing) {
  const renderedSkills = skills.map((skill) => [
    "  {",
    `    id: ${JSON.stringify(skill.id)},`,
    `    name: ${JSON.stringify(skill.name)},`,
    `    description: ${JSON.stringify(skill.description)},`,
    `    prompt: ${JSON.stringify(skill.prompt)},`,
    `    source: ${JSON.stringify(skill.source)},`,
    "  },",
  ].join("\n")).join("\n");
  return [
    "/**",
    " * AUTO-GENERATED by scripts/sync-agent-skills.mjs — do not edit by hand.",
    " * Run `node scripts/sync-agent-skills.mjs` after changing skills/ai-fde-hub/, skills/{editing,subtitle,render,publish,digital-human-real,documentary-real-video}/ or skills/skill-routing.json.",
    " */",
    "",
    "export interface GeneratedSkillDefinition {",
    "  readonly id: string;",
    "  readonly name: string;",
    "  readonly description: string;",
    "  readonly prompt: string;",
    "  readonly source: string;",
    "}",
    "",
    "export const FDE_SKILL_PACK: readonly GeneratedSkillDefinition[] = [",
    renderedSkills,
    "];",
    "",
    `export const SKILL_ROUTING_DATA = ${JSON.stringify(routing, null, 2)} as const;`,
    "",
  ].join("\n");
}

const skills = await collectSkills();
const routing = await readJson(ROUTING_FILE, "skill routing");
const opencodeConfig = await readJson(OPENCODE_CONFIG, "opencode config");
const builtins = await builtinSkillIds();
const validationErrors = validateRouting(routing, skills.map((skill) => skill.id), builtins, opencodeConfig);
if (validationErrors.length > 0) {
  for (const message of validationErrors) console.error(`ERROR: ${message}`);
  process.exit(1);
}

const pending = [];
for (const skill of skills) {
  const targetFile = path.join(TARGET_DIR, skill.id, "SKILL.md");
  let existing = null;
  try {
    existing = await readFile(targetFile, "utf8");
  } catch {
    // missing -> will be created
  }
  if (existing === skill.content) continue;
  pending.push({ skill, targetFile, exists: existing !== null });
}

// Remove stale synced skill directories that are no longer in the canonical pack.
const expectedIds = new Set(skills.map((skill) => skill.id));
const staleFiles = [];
try {
  const entries = await readdir(TARGET_DIR, { withFileTypes: true });
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (expectedIds.has(entry.name)) continue;
    const staleFile = path.join(TARGET_DIR, entry.name, "SKILL.md");
    try {
      await readFile(staleFile, "utf8");
      staleFiles.push(staleFile);
    } catch {
      // directory without SKILL.md is not a synced skill
    }
  }
} catch {
  // target dir missing -> created on write
}

const generated = renderGenerated(skills, routing);
let generatedExisting = null;
try {
  generatedExisting = await readFile(GENERATED_FILE, "utf8");
} catch {
  // missing -> will be created
}
const generatedChanged = generatedExisting !== generated;

if (checkOnly) {
  let failed = false;
  for (const item of pending) {
    failed = true;
    console.error(`${item.exists ? "out of sync" : "missing"}: ${path.relative(ROOT, item.targetFile)}`);
  }
  for (const file of staleFiles) {
    failed = true;
    console.error(`stale: ${path.relative(ROOT, file)}`);
  }
  if (generatedChanged) {
    failed = true;
    console.error(`${generatedExisting === null ? "missing" : "out of sync"}: ${path.relative(ROOT, GENERATED_FILE)}`);
  }
  if (failed) process.exit(1);
  console.log(`OK: ${skills.length} skills synced in .opencode/skills + runtime registry (${Object.keys(routing.workflows).length} workflows)`);
} else {
  for (const item of pending) {
    await mkdir(path.dirname(item.targetFile), { recursive: true });
    await writeFile(item.targetFile, item.skill.content, "utf8");
    console.log(`${item.exists ? "updated" : "created"}: ${path.relative(ROOT, item.targetFile)}`);
  }
  for (const file of staleFiles) {
    console.log(`stale (left in place, remove manually if unused): ${path.relative(ROOT, file)}`);
  }
  if (generatedChanged) {
    await mkdir(path.dirname(GENERATED_FILE), { recursive: true });
    await writeFile(GENERATED_FILE, generated, "utf8");
    console.log(`${generatedExisting === null ? "created" : "updated"}: ${path.relative(ROOT, GENERATED_FILE)}`);
  }
  if (pending.length === 0 && !generatedChanged) {
    console.log(`OK: ${skills.length} skills already up to date`);
  }
}
