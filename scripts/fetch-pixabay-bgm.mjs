#!/usr/bin/env node
/**
 * Put a Pixabay Music track into the OpenReel materials library.
 *
 * Pixabay's site is behind Cloudflare bot protection, so the search itself is
 * done by a human (or the official API with a free key); this script takes the
 * result and does the deterministic part: download (or copy) the audio, store
 * it under materials/bgm and register it in manifest.json with its source.
 *
 * Usage:
 *   node scripts/fetch-pixabay-bgm.mjs <url-or-local-file> [--name "Track title"]
 *
 * Accepted inputs:
 *   - a direct audio URL (e.g. https://cdn.pixabay.com/audio/....mp3)
 *   - a local mp3/wav/ogg file already downloaded from Pixabay
 * Not accepted: a Pixabay track *page* URL (Cloudflare blocks scraping).
 *
 * The printed path can be passed as the `bgm` option of a video job.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const AUDIO_EXT = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".opus"]);

function usage(code = 0) {
  console.log(`Usage: node scripts/fetch-pixabay-bgm.mjs <url-or-local-file> [--name "Track title"]`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (!args.length) usage(2);
let input = "";
let name = "";
while (args.length) {
  const a = args.shift();
  if (a === "--name") name = args.shift() ?? "";
  else if (a === "-h" || a === "--help") usage();
  else if (!input) input = a;
  else usage(2);
}
if (!input) usage(2);

const dataDir = process.env.OPENREEL_DATA_DIR || path.join(os.homedir(), ".openreel", "server");
const bgmDir = path.join(dataDir, "materials", "bgm");
const manifestPath = path.join(dataDir, "materials", "manifest.json");
fs.mkdirSync(bgmDir, { recursive: true });

function register(rel, entry) {
  let manifest = {};
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    manifest = {};
  }
  manifest[rel] = { ...(manifest[rel] || {}), ...entry };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function safeName(value) {
  return value.replace(/[^\w.\-()\u4e00-\u9fff ]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80);
}

async function main() {
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const ext = path.extname(url.pathname).toLowerCase();
    if (!AUDIO_EXT.has(ext)) {
      console.error(`[error] not a direct audio URL (got ${ext || "no extension"}): ${input}`);
      console.error("        Pixabay track pages are Cloudflare-protected; open the track,");
      console.error("        copy the direct .mp3 link (cdn.pixabay.com/audio/...) or download the file,");
      console.error("        then pass it here.");
      process.exit(1);
    }
    const fileName = safeName(name || path.basename(url.pathname, ext)) + ext;
    const out = path.join(bgmDir, fileName);
    if (!fs.existsSync(out)) {
      console.log(`[get]  ${url.href}`);
      const res = await fetch(url.href, { redirect: "follow" });
      if (!res.ok) {
        console.error(`[error] HTTP ${res.status} ${res.statusText}`);
        process.exit(1);
      }
      const tmp = `${out}.part`;
      fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
      fs.renameSync(tmp, out);
    } else {
      console.log(`[skip] ${out}`);
    }
    register(`bgm/${fileName}`, { name: name || fileName, source: "pixabay", url: url.href, tags: ["bgm", "pixabay"] });
    console.log(out);
    return;
  }

  // Local file already downloaded from Pixabay.
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) {
    console.error(`[error] file not found: ${abs}`);
    process.exit(1);
  }
  const ext = path.extname(abs).toLowerCase();
  if (!AUDIO_EXT.has(ext)) {
    console.error(`[error] unsupported audio extension: ${ext}`);
    process.exit(1);
  }
  const sha = createHash("sha1").update(fs.readFileSync(abs)).digest("hex").slice(0, 8);
  const fileName = safeName(name || path.basename(abs, ext)) + `-${sha}` + ext;
  const out = path.join(bgmDir, fileName);
  if (!fs.existsSync(out)) fs.copyFileSync(abs, out);
  register(`bgm/${fileName}`, { name: name || fileName, source: "pixabay", tags: ["bgm", "pixabay"] });
  console.log(out);
}

main().catch((err) => {
  console.error(`[error] ${err?.message || err}`);
  process.exit(1);
});
