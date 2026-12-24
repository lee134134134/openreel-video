/**
 * Shared dotenv loader for the pipeline scripts (doctor / bootstrap / M6).
 *
 * Scripts previously read only `process.env`, so COMFYUI_DIR from the repo root
 * `.env` was ignored and doctor reported `~/ComfyUI` even on machines whose
 * stack lives on an external volume. Load root `.env` first, then
 * `apps/server/.env` (for FFMPEG_PATH, FASTMETAL_BASE_URL, ...), never
 * overriding variables already present in the real process environment.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");

export function parseEnvText(text) {
  const result = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t").replace(/\\"/g, '"');
      }
    } else {
      // Unquoted values end at an unescaped inline comment.
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    result[key] = value;
  }
  return result;
}

export function readEnvFile(filePath) {
  try {
    return parseEnvText(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Merge `.env` files into process.env. Existing process env wins; earlier
 * files win over later files. Returns the list of effective values.
 */
export function loadRepoEnv(repoRoot = REPO_ROOT, files = [".env", "apps/server/.env"]) {
  const merged = {};
  for (const relative of files) {
    Object.assign(merged, readEnvFile(path.join(repoRoot, relative)));
  }
  for (const [key, value] of Object.entries(merged)) {
    if (process.env[key] === undefined || process.env[key] === "") process.env[key] = value;
  }
  return process.env;
}

/** CLI mode: print safely single-quoted `export KEY='...'` lines for shell scripts. */
function printShellExports(argv) {
  const requested = argv.filter((arg) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg));
  loadRepoEnv(REPO_ROOT);
  const keys = requested.length ? requested : Object.keys(process.env);
  for (const key of keys) {
    const value = process.env[key];
    if (value === undefined) continue;
    const escaped = String(value).replace(/'/g, `'\\''`);
    process.stdout.write(`export ${key}='${escaped}'\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  printShellExports(process.argv.slice(2));
}
