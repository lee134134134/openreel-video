#!/usr/bin/env node
/**
 * Unified TTS verification entry (Phase 3 script convergence).
 *
 * Modes:
 *   --smoke   (default) API/health + synth + job smoke via scripts/tts-smoke.mjs
 *   --static  static checks + unit tests via scripts/verify-indextts2-tts.mjs
 *   --live    live indexTTS2 synthesis verification via scripts/verify-indextts2-tts.mjs --live
 *   --all     --static + --smoke
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const argv = new Set(process.argv.slice(2));
const run = (script, args) => {
  console.log(`\n▶ node ${script} ${args.join(" ")}`.trim());
  const result = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: ROOT,
    stdio: "inherit",
  });
  return result.status ?? 1;
};

const mode = argv.has("--static")
  ? "static"
  : argv.has("--live")
    ? "live"
    : argv.has("--all")
      ? "all"
      : "smoke";

let status = 0;
if (mode === "static") {
  status = run("scripts/verify-indextts2-tts.mjs", []);
} else if (mode === "live") {
  status = run("scripts/verify-indextts2-tts.mjs", ["--live"]);
} else if (mode === "all") {
  status = run("scripts/verify-indextts2-tts.mjs", []);
  if (status === 0) status = run("scripts/tts-smoke.mjs", ["--mode", "all"]);
} else {
  const pass = [...argv].find((arg) => arg.startsWith("--base="));
  const tts = [...argv].find((arg) => arg.startsWith("--tts="));
  const args = ["--mode", "all"];
  if (pass) args.push("--base", pass.slice("--base=".length));
  if (tts) args.push("--tts", tts.slice("--tts=".length));
  status = run("scripts/tts-smoke.mjs", args);
}
process.exit(status);
