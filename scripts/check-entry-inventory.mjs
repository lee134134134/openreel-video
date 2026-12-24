#!/usr/bin/env node
/**
 * 入口清单守卫（Phase 0 / P5-5）：
 *  - apps/web/src、scripts、skills 不得再引用已废弃的兼容路由（迁移说明文档行除外）；
 *  - 服务端规范路由必须存在；
 *  - 兼容层必须保留统一开关（legacy-api.ts，OPENREEL_LEGACY_API）。
 *
 * 只读检查，CI 与本地均可运行：`pnpm verify:entries` / `node scripts/check-entry-inventory.mjs`。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SELF = path.relative(ROOT, fileURLToPath(import.meta.url));

const DEPRECATED = [
  { name: "/tts/speak", re: /\/tts\/speak\b/ },
  { name: "/tts/voiceover", re: /\/tts\/voiceover\b/ },
  { name: "/videogen/voiceover", re: /\/videogen\/voiceover\b/ },
  { name: "/videogen/pipeline", re: /\/videogen\/pipeline\b/ },
  { name: "/videogen/jobs/run", re: /\/videogen\/jobs\/run\b/ },
  { name: "/orchestration", re: /\/api\/orchestration\b|\/orchestration\// },
];

const CANONICAL = [
  "/api/tts/synthesize",
  "/api/tts/jobs",
  "/api/tts/script",
  "/api/videogen/plans",
  "/api/videogen/scripts",
  "/api/videogen/jobs",
  "/api/videogen/live",
  "/api/videogen/lipsync",
  "/api/render/assemble",
];

const SCAN_DIRS = ["apps/web/src", "scripts", "skills"];
const EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".py", ".sh"]);
const MIGRATION_NOTE = /兼容层|已废弃|Deprecated|deprecated|旧路由|迁移|Sunset|legacy/i;
const IGNORE_DIRS = new Set(["node_modules", "dist", "build", ".git", "coverage", "__pycache__"]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".gitignore") continue;
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (EXTS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

const violations = [];
const files = [];
for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir), files);

for (const file of files) {
  const rel = path.relative(ROOT, file);
  if (rel === SELF) continue;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (MIGRATION_NOTE.test(line)) continue;
    for (const item of DEPRECATED) {
      if (item.re.test(line)) {
        violations.push(`${rel}:${index + 1} 引用了已废弃路由 ${item.name}: ${line.trim().slice(0, 140)}`);
      }
    }
  }
}

// Server routes and legacy compatibility layer checks.
const serverRoot = path.join(ROOT, "apps/server/src");
const serverFiles = [];
function walkServer(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkServer(full);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) serverFiles.push(full);
  }
}
walkServer(serverRoot);
const serverText = serverFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
const legacyFile = path.join(ROOT, "apps/server/src/common/legacy-api.ts");
if (!fs.existsSync(legacyFile) || !fs.readFileSync(legacyFile, "utf8").includes("OPENREEL_LEGACY_API")) {
  violations.push("兼容层 apps/server/src/common/legacy-api.ts 缺少 OPENREEL_LEGACY_API 开关");
}
const missingCanonical = CANONICAL.filter((route) => {
  const suffix = route.replace(/^\/api/, "");
  return !serverText.includes(`@Controller("${route.split("/")[2]}")`) && !serverText.includes(suffix.split("/").pop());
});
if (missingCanonical.length) {
  violations.push(`服务端缺少规范路由标记: ${missingCanonical.join(", ")}`);
}

const scanned = files.length;
if (violations.length) {
  console.error(`✖ 入口清单守卫失败（扫描 ${scanned} 个文件）：`);
  for (const item of violations) console.error(`  - ${item}`);
  process.exit(1);
}
console.log(`✓ 入口清单守卫通过：扫描 ${scanned} 个文件，0 处废弃路由引用，规范路由与兼容层存在。`);
