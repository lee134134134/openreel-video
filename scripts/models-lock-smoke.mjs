#!/usr/bin/env node
/**
 * Smoke test for skills/video-pipeline/scripts/models-lock.mjs.
 *
 * Builds a throwaway fixture repo + ComfyUI tree, generates a lock file, then
 * proves verification catches same-size tampering, deletion and size changes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO_ROOT, "skills/video-pipeline/scripts/models-lock.mjs");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function runCli(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runJson(args) {
  const result = runCli([...args, "--json"]);
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `stdout is not pure JSON (${error.message})\nargs: ${args.join(" ")}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return { ...result, json };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "models-lock-smoke-"));
try {
  const repoRoot = path.join(tmp, "repo");
  const comfyDir = path.join(tmp, "ComfyUI");
  const lockPath = path.join(repoRoot, "models.lock");

  const alpha = path.join(comfyDir, "models/checkpoints/alpha.safetensors");
  const beta = path.join(comfyDir, "models/vae/beta.safetensors");
  const gamma = path.join(repoRoot, "services/whisper/models/onnx-community/gamma.onnx");
  const epsilon = path.join(repoRoot, "services/indextts2/checkpoints/epsilon.pth");
  const alphaContent = Buffer.from("alpha-model-".repeat(400));
  const betaContent = Buffer.from("beta-model-".repeat(500));
  write(alpha, alphaContent);
  write(beta, betaContent);
  write(gamma, Buffer.from("gamma-model-".repeat(300)));
  write(epsilon, Buffer.from("epsilon-model-".repeat(100)));
  // Files that must NOT enter the lock file.
  write(path.join(comfyDir, "models/checkpoints/put_placeholder"), "placeholder");
  write(path.join(comfyDir, "models/checkpoints/README.md"), "readme");
  write(path.join(comfyDir, "models/checkpoints/weights.safetensors.part"), "partial");
  write(path.join(repoRoot, "services/whisper/models/.hidden/ignored.onnx"), "hidden");
  write(path.join(repoRoot, "services/indextts2/checkpoints/config.yaml"), "config");

  const baseArgs = ["--root", repoRoot, "--comfyui", comfyDir, "--lock", lockPath];

  // Generate
  const generated = runJson(["generate", ...baseArgs]);
  check(generated.status === 0, `generate exits 0 (got ${generated.status}: ${generated.stderr})`);
  check(generated.json.ok === true, "generate report ok");
  check(generated.json.command === "generate", "generate report command");
  check(generated.json.entries === 4, `generate found 4 model files (got ${generated.json.entries})`);
  check(fs.existsSync(lockPath), "models.lock written");
  check(!fs.existsSync(`${lockPath}.part`), "no .part left behind");

  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  check(lock.version === 1, "lock version is 1");
  check(lock.roots.comfyui === "${COMFYUI_DIR}", "lock records ${COMFYUI_DIR}");
  check(lock.roots.repo === "${REPO_ROOT}", "lock records ${REPO_ROOT}");
  const lockedPaths = lock.entries.map((entry) => entry.path);
  check(lockedPaths.includes("${COMFYUI_DIR}/models/checkpoints/alpha.safetensors"), "alpha path tokenized");
  check(lockedPaths.includes("${COMFYUI_DIR}/models/vae/beta.safetensors"), "beta path tokenized");
  check(lockedPaths.includes("${REPO_ROOT}/services/whisper/models/onnx-community/gamma.onnx"), "gamma path tokenized");
  check(lockedPaths.includes("${REPO_ROOT}/services/indextts2/checkpoints/epsilon.pth"), "epsilon path tokenized");
  check(lockedPaths.length === 4, "no ignored fixture file entered the lock");
  check(!lockedPaths.some((item) => /put_|README|\.part$|config\.yaml|\.hidden/.test(item)), "ignored patterns excluded");
  const lockText = fs.readFileSync(lockPath, "utf8");
  check(!lockText.includes(tmp), "lock text contains no absolute fixture paths");
  check(!lockText.includes(os.homedir()), "lock text contains no home directory path");
  check(
    lock.entries.every((entry) => entry.size > 0 && /^[a-f0-9]{64}$/.test(entry.sha256)),
    "entries carry size and sha256",
  );
  check(
    lockedPaths.every((item, index) => index === 0 || lockedPaths[index - 1].localeCompare(item) < 0),
    "entries sorted by path",
  );

  // Verify default command (no subcommand) passes
  const passed = runJson(baseArgs);
  check(passed.status === 0, `verify exits 0 (got ${passed.status}: ${passed.stderr})`);
  check(passed.json.ok === true, "verify report ok");
  check(passed.json.command === "verify", "verify report command");
  check(passed.json.checked === 4 && passed.json.passed === 4, "verify counts 4/4");
  check(passed.json.missing.length === 0 && passed.json.mismatches.length === 0, "verify finds no issues");

  // Same-size tamper
  const tampered = Buffer.from(alphaContent);
  tampered[0] ^= 0xff;
  fs.writeFileSync(alpha, tampered);
  const tamperResult = runJson(["verify", ...baseArgs]);
  check(tamperResult.status === 1, `tampered file exits 1 (got ${tamperResult.status})`);
  check(tamperResult.json.ok === false, "tampered report ok=false");
  check(tamperResult.json.passed === 3, "tampered report passed=3");
  check(tamperResult.json.missing.length === 0, "tamper is not reported as missing");
  check(tamperResult.json.mismatches.length === 1, "tamper reports one mismatch");
  const tamperItem = tamperResult.json.mismatches[0];
  check(tamperItem.path === "${COMFYUI_DIR}/models/checkpoints/alpha.safetensors", "tamper path tokenized");
  check(tamperItem.reason === "sha256", "tamper reason sha256");
  check(tamperItem.expectedSize === tamperItem.actualSize, "tamper size unchanged");
  check(tamperItem.expectedSha256 !== tamperItem.actualSha256, "tamper hashes differ");
  const humanTamper = runCli(["verify", ...baseArgs]);
  check(humanTamper.status === 1, "human tamper exits 1");
  check(humanTamper.stdout.includes("哈希不匹配"), "human output mentions hash mismatch");
  check(humanTamper.stdout.includes("${COMFYUI_DIR}/models/checkpoints/alpha.safetensors"), "human output path");

  // Restore content, delete a model
  fs.writeFileSync(alpha, alphaContent);
  const restored = runJson(["verify", ...baseArgs]);
  check(restored.status === 0 && restored.json.ok === true, "restored file verifies");
  fs.rmSync(beta);
  const missingResult = runJson(["verify", ...baseArgs]);
  check(missingResult.status === 1, `deleted model exits 1 (got ${missingResult.status})`);
  check(missingResult.json.ok === false, "missing report ok=false");
  check(missingResult.json.passed === 3, "missing report passed=3");
  check(
    missingResult.json.missing.length === 1 &&
      missingResult.json.missing[0] === "${COMFYUI_DIR}/models/vae/beta.safetensors",
    "missing file reported with tokenized path",
  );
  check(missingResult.json.mismatches.length === 0, "deleted file is not counted as mismatch");

  // Recreate with a different size
  write(beta, Buffer.alloc(100, 7));
  const sizeResult = runJson(["verify", ...baseArgs]);
  check(sizeResult.status === 1, `size change exits 1 (got ${sizeResult.status})`);
  check(sizeResult.json.missing.length === 0, "size change is not missing");
  check(sizeResult.json.mismatches.length === 1, "size change reports one mismatch");
  const sizeItem = sizeResult.json.mismatches[0];
  check(sizeItem.reason === "size", "size change reason");
  check(sizeItem.expectedSize === betaContent.length && sizeItem.actualSize === 100, "size details");
  const humanSize = runCli(["verify", ...baseArgs]);
  check(humanSize.stdout.includes("大小变化"), "human output mentions size change");

  // Usage errors and help
  const unknown = runCli(["--bogus", ...baseArgs]);
  check(unknown.status === 1, "unknown arg exits 1");
  check(unknown.stderr.includes("未知参数"), "unknown arg message");
  const help = runCli(["--help"]);
  check(help.status === 0, "help exits 0");
  check(help.stdout.includes("models.lock") && help.stdout.includes("bootstrap.mjs"), "help documents lock and bootstrap");

  console.log(`models-lock smoke passed: ${assertions} assertions`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
