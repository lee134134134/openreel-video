#!/usr/bin/env node
/**
 * Template package tooling for the templates/<id>/ format (docs/template-format.md).
 *
 * Usage:
 *   node scripts/template-pack.mjs validate <dir>
 *   node scripts/template-pack.mjs pack <dir> [--out <file>]
 *   node scripts/template-pack.mjs import <bundle.json> --out-dir <dir> [--force]
 *   node scripts/template-pack.mjs smoke <dir>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ASPECT_RE = /^\d+:\d+$/;
const SKILL_PATH_RE = /^skills\/[A-Za-z0-9._\-/]+\.md$/;
const FORMAT_VERSION = 1;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fail(message) {
  throw new Error(message);
}

export function validateManifest(manifest) {
  if (!isObject(manifest)) fail("manifest.json must contain a JSON object");
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
    fail("manifest.schemaVersion must be 1");
  }
  if (typeof manifest.id !== "string" || !SLUG_RE.test(manifest.id)) {
    fail("manifest.id must match ^[a-z0-9][a-z0-9_-]*$");
  }
  if (manifest.id.startsWith("builtin-")) fail("manifest.id cannot use the reserved builtin- prefix");
  for (const field of ["title", "version", "source", "license"]) {
    if (typeof manifest[field] !== "string" || !manifest[field].trim()) {
      fail(`manifest.${field} is required`);
    }
  }
  if (typeof manifest.aspect !== "string" || !ASPECT_RE.test(manifest.aspect)) {
    fail("manifest.aspect must look like 16:9, 9:16 or 1:1");
  }
  if (manifest.tags !== undefined && (!Array.isArray(manifest.tags) || manifest.tags.some((tag) => typeof tag !== "string"))) {
    fail("manifest.tags must be an array of strings");
  }
  if (manifest.skills !== undefined) {
    if (!Array.isArray(manifest.skills)) fail("manifest.skills must be an array");
    for (const skillPath of manifest.skills) {
      if (typeof skillPath !== "string" || !SKILL_PATH_RE.test(skillPath) || skillPath.includes("..")) {
        fail(`invalid manifest.skills entry: ${String(skillPath)}`);
      }
    }
  }
  return manifest;
}

export function validateTemplate(template) {
  if (!isObject(template)) fail("template.json must contain a JSON object");
  if (typeof template.id !== "string" || !SLUG_RE.test(template.id)) fail("template.id is required");
  if (typeof template.name !== "string" || !template.name.trim()) fail("template.name is required");
  if (!isObject(template.timeline)) fail("template.timeline is required");
  return template;
}

function collectSkills(dir) {
  const skillsDir = path.join(dir, "skills");
  if (!fs.existsSync(skillsDir)) return [];
  const results = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const rel = path.relative(dir, full).split(path.sep).join("/");
        if (!SKILL_PATH_RE.test(rel)) fail(`unsupported skill path: ${rel}`);
        results.push({ path: rel, content: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(skillsDir);
  return results;
}

function isPng(bytes) {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

export function packTemplateDir(dir) {
  const root = path.resolve(dir);
  const manifestPath = path.join(root, "manifest.json");
  const templatePath = path.join(root, "template.json");
  if (!fs.existsSync(manifestPath)) fail(`missing manifest.json in ${root}`);
  if (!fs.existsSync(templatePath)) fail(`missing template.json in ${root}`);
  const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  const template = validateTemplate(JSON.parse(fs.readFileSync(templatePath, "utf8")));
  if (template.id !== manifest.id) fail(`template.id (${template.id}) must match manifest.id (${manifest.id})`);

  const previewRel = typeof manifest.preview === "string" && manifest.preview ? manifest.preview : "preview.png";
  if (path.isAbsolute(previewRel) || previewRel.includes("..")) fail("manifest.preview must be a relative path inside the template directory");
  const previewPath = path.join(root, previewRel);
  if (!fs.existsSync(previewPath)) fail(`missing preview image: ${previewRel}`);
  const previewBytes = fs.readFileSync(previewPath);
  if (!isPng(previewBytes)) fail(`preview must be a PNG image: ${previewRel}`);

  const skills = collectSkills(root);
  if (Array.isArray(manifest.skills)) {
    const included = new Set(skills.map((skill) => skill.path));
    for (const declared of manifest.skills) {
      if (!included.has(declared)) fail(`manifest.skills entry not found on disk: ${declared}`);
    }
  }

  return {
    formatVersion: FORMAT_VERSION,
    manifest: { ...manifest, preview: previewRel },
    template,
    preview: {
      filename: previewRel,
      contentType: "image/png",
      base64: previewBytes.toString("base64"),
    },
    skills,
  };
}

export function validateBundle(bundle) {
  if (!isObject(bundle)) fail("bundle must be a JSON object");
  if (bundle.formatVersion !== FORMAT_VERSION) fail(`unsupported bundle formatVersion (expected ${FORMAT_VERSION})`);
  const manifest = validateManifest(bundle.manifest);
  const template = validateTemplate(bundle.template);
  if (template.id !== manifest.id) fail("bundle template.id must match manifest.id");
  if (!isObject(bundle.preview) || bundle.preview.contentType !== "image/png" || typeof bundle.preview.base64 !== "string") {
    fail("bundle.preview must contain a PNG contentType and base64 payload");
  }
  const previewBytes = Buffer.from(bundle.preview.base64, "base64");
  if (!isPng(previewBytes)) fail("bundle.preview.base64 is not a PNG image");
  const skills = [];
  if (bundle.skills !== undefined) {
    if (!Array.isArray(bundle.skills)) fail("bundle.skills must be an array");
    for (const skill of bundle.skills) {
      if (!isObject(skill) || typeof skill.path !== "string" || typeof skill.content !== "string") {
        fail("invalid bundle skill entry");
      }
      if (!SKILL_PATH_RE.test(skill.path) || skill.path.includes("..")) fail(`invalid skill path: ${skill.path}`);
      skills.push({ path: skill.path, content: skill.content });
    }
  }
  return { manifest, template, previewBytes, previewFilename: bundle.preview.filename || manifest.preview || "preview.png", skills };
}

export function importTemplateBundle(bundle, outDir, options = {}) {
  const parsed = validateBundle(bundle);
  const target = path.resolve(outDir);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
    if (!options.force) fail(`output directory is not empty: ${target} (use --force to overwrite)`);
  }
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "manifest.json"), `${JSON.stringify(parsed.manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(target, "template.json"), `${JSON.stringify(parsed.template, null, 2)}\n`, "utf8");
  const previewName = path.basename(parsed.previewFilename);
  fs.writeFileSync(path.join(target, previewName), parsed.previewBytes);
  for (const skill of parsed.skills) {
    const skillFile = path.resolve(target, skill.path);
    if (!skillFile.startsWith(target + path.sep)) fail(`skill path escapes output directory: ${skill.path}`);
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(skillFile, skill.content, "utf8");
  }
  return {
    dir: target,
    files: ["manifest.json", "template.json", previewName, ...parsed.skills.map((skill) => skill.path)],
  };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function smoke(dir) {
  const bundle = packTemplateDir(dir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-template-smoke-"));
  try {
    const bundlePath = path.join(tmp, "bundle.json");
    fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
    const importedDir = path.join(tmp, "imported");
    const imported = importTemplateBundle(JSON.parse(fs.readFileSync(bundlePath, "utf8")), importedDir);
    const repacked = packTemplateDir(importedDir);
    if (JSON.stringify(repacked) !== JSON.stringify(bundle)) {
      fail("repacked bundle differs from original bundle");
    }
    return {
      id: bundle.manifest.id,
      skills: bundle.skills.map((skill) => skill.path),
      previewBytes: Buffer.from(bundle.preview.base64, "base64").length,
      importedFiles: imported.files,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  try {
    if (command === "validate") {
      const dir = positional[1];
      if (!dir) fail("missing template directory");
      const bundle = packTemplateDir(dir);
      console.log(`OK: template ${bundle.manifest.id} valid (preview ${bundle.preview.filename}, ${bundle.skills.length} skill file(s))`);
      return;
    }
    if (command === "pack") {
      const dir = positional[1];
      if (!dir) fail("missing template directory");
      const bundle = packTemplateDir(dir);
      const text = `${JSON.stringify(bundle, null, 2)}\n`;
      if (typeof flags.out === "string") {
        const out = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, text, "utf8");
        console.log(`OK: packed ${bundle.manifest.id} -> ${out}`);
      } else {
        process.stdout.write(text);
      }
      return;
    }
    if (command === "import") {
      const bundlePath = positional[1];
      const outDir = flags["out-dir"];
      if (!bundlePath || typeof outDir !== "string") fail("usage: import <bundle.json> --out-dir <dir> [--force]");
      const bundle = JSON.parse(fs.readFileSync(path.resolve(bundlePath), "utf8"));
      const result = importTemplateBundle(bundle, outDir, { force: Boolean(flags.force) });
      console.log(`OK: imported template into ${result.dir} (${result.files.length} files)`);
      return;
    }
    if (command === "smoke") {
      const dir = positional[1];
      if (!dir) fail("missing template directory");
      const result = smoke(dir);
      console.log(`OK: template pack/import smoke passed for ${result.id} (preview ${result.previewBytes} bytes, skills ${result.skills.length})`);
      return;
    }
    console.error("Usage: node scripts/template-pack.mjs <validate|pack|import|smoke> ...");
    process.exitCode = 2;
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
