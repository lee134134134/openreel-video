#!/usr/bin/env node
/**
 * IndexTTS2 TTS optimization verification checklist (runnable).
 *
 * Usage:
 *   node scripts/verify-indextts2-tts.mjs                 # static checks + unit tests
 *   node scripts/verify-indextts2-tts.mjs --live          # also hit local TTS service
 *   INDEXTTS2_URL=http://127.0.0.1:8787 node scripts/verify-indextts2-tts.mjs --live
 */
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const live = process.argv.includes("--live");
const ttsUrl = (process.env.INDEXTTS2_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
let failed = 0;

function ok(name, cond, detail = "") {
  const mark = cond ? "PASS" : "FAIL";
  if (!cond) failed++;
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function run(cmd) {
  execSync(cmd, { cwd: root, stdio: "inherit" });
}

console.log("== 1) Static/code checks ==");
const serve = await import("node:fs").then((m) => m.readFileSync(join(root, "services/indextts2/serve.py"), "utf8"));
ok("serve.py keeps terminal punctuation", !serve.includes('return t.strip(" ，")'));
ok("serve.py has text integrity validation", serve.includes("def validate_text_integrity"));
ok("serve.py ensures terminal punctuation before synth", serve.includes("_ensure_terminal_punctuation(spoken)"));
ok("serve.py tail fade is configurable/softer", serve.includes("TAIL_FADE_MS") && serve.includes("apad=pad_dur="));

const adapter = await import("node:fs").then((m) => m.readFileSync(join(root, "apps/server/src/tts/indextts2.adapter.ts"), "utf8"));
ok("adapter tail keep is conservative", adapter.includes("INDEXTTS2_TRIM_TAIL_KEEP_MS"));
ok("adapter chunk default reduced", adapter.includes("INDEXTTS2_CHUNK_CHARS\", 280"));
ok("adapter adds segment edge fade", adapter.includes("afade=t=in:st=0:d=0.080"));

console.log("\n== 2) Unit tests ==");
try {
  run("npx vitest run apps/server/src/tts/spoken-text.test.ts apps/server/src/tts/tts-chunking.test.ts apps/server/src/tts/tts-quality.test.ts apps/server/src/tts/indextts2.adapter.test.ts");
  ok("tts unit tests", true);
} catch {
  ok("tts unit tests", false);
}

console.log("\n== 3) Manual listening checklist ==");
for (const item of [
  "句末无硬截断：最后一个字有自然收尾/衰减，不吞字",
  "长句有停顿：逗号/顿号/分号处有可感知换气，不赶字",
  "枚举项清晰：并列项之间不黏连，术语发音稳定",
  "音质干净：无明显爆破/金属尾音/电流感，响度一致",
  "文本完整：末尾无缺字（如“阻塞等…”应被完整性校验发现）",
]) {
  console.log(`- [ ] ${item}`);
}

if (live) {
  console.log(`\n== 4) Live synthesis smoke (${ttsUrl}) ==`);
  const health = await fetch(`${ttsUrl}/health`).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  ok("health reachable", !!health.ok, JSON.stringify(health));
  if (health.ok) {
    const text = "这是一段用于验收的中文配音测试。我们检查句末收音是否完整，停顿是否自然，专业术语是否清晰。";
    const res = await fetch(`${ttsUrl}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, speed: 0.86, emotion: "warm", styleDegree: 0.55 }),
    });
    ok("POST /tts returns 200", res.ok, `status=${res.status}`);
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      const dir = mkdtempSync(join(tmpdir(), "indextts2-verify-"));
      const out = join(dir, "sample.wav");
      writeFileSync(out, buf);
      ok("wav not empty", buf.length > 1024, `${buf.length} bytes`);
      ok("wav header", buf.subarray(0, 4).toString("ascii") === "RIFF");
      console.log(`Saved sample: ${out}`);
      // Optional ffprobe stats
      try {
        const probe = execSync(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${out}"`, { encoding: "utf8" }).trim();
        ok("duration present", Number(probe) > 1, `${probe}s`);
      } catch {
        console.log("[SKIP] ffprobe not available");
      }
      console.log(`Listen: open "${out}"`);
    }
  }
}

console.log(`\n== Result: ${failed === 0 ? "PASS" : `FAIL (${failed})`} ==`);
process.exit(failed === 0 ? 0 : 1);
