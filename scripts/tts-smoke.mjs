#!/usr/bin/env node
/**
 * M6 TTS/口播 smoke 验收脚本（本地）。
 *
 * 用途：验证 indexTTS2 + /api/tts/* 链路可用（健康检查 / 短文合成 / 长文任务）。
 * 不依赖浏览器；默认不触发 lipsync（需要 ComfyUI 工作流与人像）。
 *
 * Usage:
 *   node scripts/tts-smoke.mjs
 *   node scripts/tts-smoke.mjs --base http://127.0.0.1:4000 --tts http://127.0.0.1:8787
 *   node scripts/tts-smoke.mjs --mode health|synth|voiceover|job|all
 */
import process from "node:process";

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    const v = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : "1";
    args.set(k, v);
  }
}

const base = String(args.get("base") || process.env.OPENREEL_BASE_URL || "http://127.0.0.1:4000").replace(/\/+$/, "");
const tts = String(args.get("tts") || process.env.INDEXTTS2_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const mode = String(args.get("mode") || "all");

const ok = (name, detail = "") => console.log(`✅ ${name}${detail ? ` — ${detail}` : ""}`);
const bad = (name, detail = "") => console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`);

async function json(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { _raw: text }; }
}

async function health() {
  const r = await fetch(`${tts}/health`).catch((e) => ({ ok: false, status: 0, _err: e }));
  if (!r.ok) { bad("indexTTS2 /health", r._err ? String(r._err.message || r._err) : `HTTP ${r.status}`); return false; }
  const j = await json(r);
  ok("indexTTS2 /health", `ok=${j.ok} fallback=${j.fallback || "(none)"}`);
  return Boolean(j.ok);
}

async function synth() {
  const r = await fetch(`${base}/api/tts/synthesize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "你好，这是 M6 文字转语音验收。速度零点八六，情绪温暖。",
      voiceId: "default",
      speed: 0.86,
      emotion: "warm",
      styleDegree: 0.55,
    }),
  });
  const j = await json(r);
  if (!r.ok) { bad("POST /api/tts/synthesize", j?.message || j?.error || JSON.stringify(j)); return null; }
  ok("POST /api/tts/synthesize", `duration=${j.durationSec}s url=${j.url}`);
  return j;
}

async function job() {
  const text = "这是 M6 长文配音任务验收。".repeat(30) + "结尾。";
  const r = await fetch(`${base}/api/tts/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, voiceId: "default", speed: 0.86, emotion: "warm", bgmMood: "calm" }),
  });
  const j = await json(r);
  if (!r.ok) { bad("POST /api/tts/jobs", j?.message || j?.error || JSON.stringify(j)); return null; }
  ok("POST /api/tts/jobs", `job=${j.id} status=${j.status} chars=${j.chars}`);
  // poll briefly
  for (let i = 0; i < 30; i++) {
    await new Promise((res) => setTimeout(res, 2000));
    const s = await fetch(`${base}/api/tts/jobs/${encodeURIComponent(j.id)}`);
    const sj = await json(s);
    console.log(`  … status=${sj.status} progress=${sj.progress ?? 0} done=${sj.chunkDone ?? 0}/${sj.chunkTotal ?? "?"}`);
    if (sj.status === "done") { ok("TTS job done", `url=${sj.url} duration=${sj.durationSec}s`); return sj; }
    if (sj.status === "failed" || sj.status === "cancelled") { bad("TTS job ended", sj.error || sj.status); return sj; }
  }
  bad("TTS job polling timeout", "任务仍在运行，可用 GET /api/tts/jobs/:id 继续查看");
  return j;
}

async function voiceover() {
  const r = await fetch(`${base}/api/tts/synthesize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      markdown: "## M6 口播验收\n这是口播语义化接口验收。速度零点八六，情绪温暖。",
      voiceId: "default",
      speed: 0.86,
      emotion: "warm",
    }),
  });
  const j = await json(r);
  if (!r.ok) { bad("POST /api/tts/synthesize", j?.message || j?.error || JSON.stringify(j)); return null; }
  ok("POST /api/tts/synthesize", `duration=${j.durationSec}s url=${j.url}`);
  return j;
}

async function main() {
  console.log(`M6 TTS smoke | base=${base} | tts=${tts} | mode=${mode}`);
  let pass = true;
  if (mode === "all" || mode === "health") pass = (await health()) && pass;
  if (mode === "all" || mode === "synth") pass = Boolean(await synth()) && pass;
  if (mode === "all" || mode === "voiceover") pass = Boolean(await voiceover()) && pass;
  if (mode === "all" || mode === "job") pass = Boolean(await job()) && pass;
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { bad("smoke script", String(e?.stack || e)); process.exit(1); });
