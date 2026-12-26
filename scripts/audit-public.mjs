#!/usr/bin/env node
// Public/open-source hygiene audit for this repository.
// Scans tracked + untracked (not ignored) files for secrets, absolute home paths,
// external machine paths, and inspects `npm pack --dry-run` contents.
//
// Usage:
//   node scripts/audit-public.mjs [--json] [--strict] [--skip-pack] [--root <dir>]
//
// Exit code 0 when every non-allowlisted finding is below error level (or none),
// 1 otherwise. `--strict` also fails on warnings. Every suppression must be an
// explicit entry with a reason in scripts/audit-public.allowlist.json.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

// Mirrors .githooks/pre-commit rule 1 (secret env/auth files, examples allowed).
const SECRET_ENV_BASENAME = /^\.env(?:\..*)?$/;
const PRIVATE_KEY_EXT = /\.(?:pem|p12|key)$/i;
// Mirrors .githooks/pre-commit rule 2 (OpenCode / generic API keys).
const SECRET_KEY_RE = /(oc_sk_|sk-)[A-Za-z0-9_-]{30,}/;
const HOME_PATH_RE = /\/(?:Users|Volumes)\//;
const EXTERNAL_PATH_RE =
  /(?<![A-Za-z0-9._-])\/(?:opt|Applications|Library|home|root|mnt|usr\/local)\//;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const PACK_SIZE_WARN_BYTES = 50 * 1024 * 1024;
const PACK_SUSPICIOUS_PREFIXES = [".superpowers/", ".githooks/", ".github/", ".opencode/"];

function parseArgs(argv) {
  const opts = { json: false, strict: false, skipPack: false, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--strict") opts.strict = true;
    else if (arg === "--skip-pack") opts.skipPack = true;
    else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory");
      opts.root = path.resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/audit-public.mjs [--json] [--strict] [--skip-pack] [--root <dir>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; `**` matches anything.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

function loadAllowlist(root) {
  const file = path.join(root, "scripts", "audit-public.allowlist.json");
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`allowlist entry #${index} must be an object`);
    }
    const { rule, path: pattern, reason } = entry;
    if (typeof rule !== "string" || !rule) throw new Error(`allowlist entry #${index} missing rule`);
    if (typeof pattern !== "string" || !pattern) throw new Error(`allowlist entry #${index} missing path`);
    if (typeof reason !== "string" || !reason.trim()) {
      throw new Error(`allowlist entry #${index} missing reason`);
    }
    return { rule, path: pattern, reason, re: globToRegExp(pattern) };
  });
}

function listRepoFiles(root) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const files = out.split("\0").filter(Boolean);
  // Keep only existing regular files (deleted-but-tracked files are skipped).
  return [...new Set(files)]
    .filter((rel) => {
      try {
        return fs.lstatSync(path.join(root, rel)).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function isSecretBasename(rel) {
  const base = rel.split("/").pop() ?? rel;
  const isEnv = SECRET_ENV_BASENAME.test(base);
  const isAuth = base === "auth.json";
  if ((isEnv || isAuth) && !base.endsWith(".example")) return true;
  return PRIVATE_KEY_EXT.test(base);
}

function severityFor(rel, codeRule) {
  const isDoc = rel.startsWith("docs/") || /\.md$/i.test(rel);
  const isTest =
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel) ||
    /(?:^|\/)(?:test|tests|__tests__|e2e|fixtures)\//.test(rel);
  const isExample = /\.example$/i.test(rel) || rel.includes(".env.example");
  if (codeRule) return isDoc || isTest || isExample ? "warn" : "error";
  return isDoc || isTest || isExample ? "warn" : "error";
}

const ALLOWLIST_REL = "scripts/audit-public.allowlist.json";

function scanFile(root, rel, findings) {
  if (isSecretBasename(rel)) {
    findings.push({
      rule: "secret-file",
      severity: "error",
      path: rel,
      message: "local env/auth/key file must not be shipped",
    });
  }
  // The allowlist file itself legitimately quotes path patterns in reasons.
  if (rel === ALLOWLIST_REL) return;
  let buffer;
  try {
    const stat = fs.statSync(path.join(root, rel));
    if (stat.size > MAX_SCAN_BYTES) return;
    buffer = fs.readFileSync(path.join(root, rel));
  } catch {
    return;
  }
  // Skip binaries (NUL in the first 8KB).
  if (buffer.subarray(0, 8192).includes(0)) return;
  const text = buffer.toString("utf8");
  const lines = text.split(/\r?\n/);

  const seenInFile = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    const secret = SECRET_KEY_RE.exec(line);
    if (secret) {
      const key = `secret-key:${lineNo}`;
      if (!seenInFile.has(key)) {
        seenInFile.add(key);
        findings.push({
          rule: "secret-key",
          severity: "error",
          path: rel,
          line: lineNo,
          message: `possible API key: ${secret[1]}…`,
        });
      }
    }

    if (HOME_PATH_RE.test(line)) {
      const key = `home-path:${lineNo}`;
      if (!seenInFile.has(key)) {
        seenInFile.add(key);
        findings.push({
          rule: "home-path",
          severity: severityFor(rel, false),
          path: rel,
          line: lineNo,
          message: excerpt(line),
        });
      }
    }

    if (EXTERNAL_PATH_RE.test(line)) {
      const key = `external-path:${lineNo}`;
      if (!seenInFile.has(key)) {
        seenInFile.add(key);
        findings.push({
          rule: "external-path",
          severity: severityFor(rel, true),
          path: rel,
          line: lineNo,
          message: excerpt(line),
        });
      }
    }
  }
}

function excerpt(line) {
  const trimmed = line.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

function inspectPack(root, findings) {
  let packInfo = null;
  let parsed;
  try {
    const stdout = execFileSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout: 120000 },
    );
    const start = stdout.indexOf("[");
    parsed = JSON.parse(start >= 0 ? stdout.slice(start) : stdout);
    packInfo = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch (error) {
    findings.push({
      rule: "pack-inspect",
      severity: "error",
      path: "npm-pack",
      message: `npm pack --dry-run failed: ${String(error?.message ?? error).slice(0, 160)}`,
    });
    return null;
  }
  if (!packInfo || !Array.isArray(packInfo.files)) {
    findings.push({
      rule: "pack-inspect",
      severity: "error",
      path: "npm-pack",
      message: "npm pack --dry-run returned no file list",
    });
    return null;
  }
  const files = packInfo.files.map((entry) => String(entry.path));
  const totalBytes = Number(packInfo.unpackedSize ?? 0);
  const totalPacked = Number(packInfo.size ?? 0);

  const byTop = new Map();
  for (const entry of packInfo.files) {
    const rel = String(entry.path);
    const top = rel.includes("/") ? `${rel.split("/")[0]}/` : "(root)";
    const size = Number(entry.size ?? 0);
    byTop.set(top, (byTop.get(top) ?? 0) + size);
  }
  const topDirs = [...byTop.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, bytes]) => `${name} ${(bytes / 1024 / 1024).toFixed(1)}MB`);

  for (const rel of files) {
    if (isSecretBasename(rel) || rel.startsWith("node_modules/")) {
      findings.push({
        rule: "pack-forbidden",
        severity: "error",
        path: `npm-pack:${rel}`,
        message: "packed file must not be published",
      });
    }
  }
  if (totalBytes > PACK_SIZE_WARN_BYTES) {
    findings.push({
      rule: "pack-hygiene",
      severity: "warn",
      path: "npm-pack:size",
      message: `${files.length} files, packed ${(totalPacked / 1024 / 1024).toFixed(1)}MB / unpacked ${(totalBytes / 1024 / 1024).toFixed(1)}MB; largest: ${topDirs.join(", ")}`,
    });
  }
  for (const prefix of PACK_SUSPICIOUS_PREFIXES) {
    const count = files.filter((entry) => entry.startsWith(prefix)).length;
    if (count > 0) {
      findings.push({
        rule: "pack-hygiene",
        severity: "warn",
        path: `npm-pack:${prefix.replace(/\/$/, "")}`,
        message: `${count} internal file(s) under ${prefix} would be included in the npm tarball`,
      });
    }
  }
  return {
    files: files.length,
    packedBytes: totalPacked,
    unpackedBytes: totalBytes,
    topDirs: Object.fromEntries(byTop),
  };
}

function matchAllowlist(entry, finding) {
  if (entry.rule !== "*" && entry.rule !== finding.rule) return false;
  return entry.re.test(finding.path);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allowlist = loadAllowlist(opts.root);
  const files = listRepoFiles(opts.root);
  const findings = [];
  for (const rel of files) scanFile(opts.root, rel, findings);
  const pack = opts.skipPack ? null : inspectPack(opts.root, findings);

  const active = [];
  const allowlisted = [];
  for (const finding of findings) {
    const entry = allowlist.find((candidate) => matchAllowlist(candidate, finding));
    if (entry) allowlisted.push({ ...finding, allowReason: entry.reason });
    else active.push(finding);
  }
  const activeErrors = active.filter((item) => item.severity === "error");
  const activeWarnings = active.filter((item) => item.severity === "warn");
  const failed = activeErrors.length > 0 || (opts.strict && activeWarnings.length > 0);

  const summary = {
    filesScanned: files.length,
    totalFindings: findings.length,
    activeErrors: activeErrors.length,
    activeWarnings: activeWarnings.length,
    allowlisted: allowlisted.length,
    failed,
    pack: pack
      ? {
          files: pack.files,
          packedBytes: pack.packedBytes,
          unpackedBytes: pack.unpackedBytes,
          topDirs: pack.topDirs,
        }
      : null,
  };

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: !failed,
          strict: opts.strict,
          summary,
          findings: { errors: activeErrors, warnings: activeWarnings },
          allowlisted: [...allowlisted].sort((a, b) => `${a.rule}:${a.path}:${a.line ?? 0}`.localeCompare(`${b.rule}:${b.path}:${b.line ?? 0}`)),
        },
        null,
        2,
      ),
    );
  } else {
    console.log("Open-source hygiene audit");
    console.log(`  scanned ${summary.filesScanned} repo files`);
    if (pack) {
      console.log(
        `  npm pack --dry-run: ${pack.files} files, packed ${(pack.packedBytes / 1024 / 1024).toFixed(1)}MB / unpacked ${(pack.unpackedBytes / 1024 / 1024).toFixed(1)}MB`,
      );
    } else if (opts.skipPack) {
      console.log("  npm pack --dry-run: skipped (--skip-pack)");
    }
    console.log(
      `  findings: ${findings.length} total, ${activeErrors.length} error(s), ${activeWarnings.length} warning(s), ${allowlisted.length} allowlisted`,
    );
    if (activeErrors.length > 0) {
      console.log("\nErrors:");
      for (const item of activeErrors) {
        console.log(`  [error] ${item.rule} ${item.path}${item.line ? `:${item.line}` : ""} — ${item.message}`);
      }
    }
    if (activeWarnings.length > 0) {
      console.log("\nWarnings:");
      for (const item of activeWarnings) {
        console.log(`  [warn] ${item.rule} ${item.path}${item.line ? `:${item.line}` : ""} — ${item.message}`);
      }
    }
    if (allowlisted.length > 0) {
      console.log("\nAllowlisted (scripts/audit-public.allowlist.json):");
      const grouped = new Map();
      for (const item of allowlisted) {
        const key = `${item.rule} ${item.path} — ${item.allowReason}`;
        grouped.set(key, (grouped.get(key) ?? 0) + 1);
      }
      for (const [key, count] of [...grouped.entries()].sort()) {
        console.log(`  [allowlisted ×${count}] ${key}`);
      }
    }
    console.log(failed ? "\nFAILED: non-allowlisted findings present." : "\nOK: audit passed.");
  }

  process.exit(failed ? 1 : 0);
}

try {
  main();
} catch (error) {
  console.error(`audit-public: ${error?.message ?? error}`);
  process.exit(2);
}
