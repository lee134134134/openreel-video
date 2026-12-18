#!/usr/bin/env node
/**
 * M6 薄封装 CLI（只调现有 API，不重复实现业务逻辑）。
 *
 * 子命令：
 *   voice   文本/Markdown -> 口播音频（/api/tts/voiceover 或 /api/tts/jobs）
 *   avatar  脚本+参考脸 -> 数字人口播任务（/api/videogen/voiceover）
 *   lipsync 图片+音频 -> 口型同步视频（/api/videogen/lipsync）
 *
 * 示例：
 *   node scripts/factory.mjs voice --text "你好世界" --out out.json
 *   node scripts/factory.mjs voice --file script.md --job --voice-id default
 *   node scripts/factory.mjs avatar --file script.md --face uploads/face.png
 *   node scripts/factory.mjs lipsync --image uploads/face.png --audio uploads/a.wav
 *   node scripts/factory.mjs voice --resume <jobId>
 */
import fs from "node:fs";
import process from "node:process";

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const k = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

const args = parse(process.argv.slice(2));
const cmd = args._[0];
const base = String(args.base || process.env.OPENREEL_BASE_URL || "http://127.0.0.1:4000").replace(/\/+$/, "");
const dryRun = Boolean(args["dry-run"]);

function usage(code = 0) {
  console.log(`Usage:
  node scripts/factory.mjs voice --text "..." [--job] [--voice-id default] [--speed 0.86] [--emotion warm] [--bgm calm]
  node scripts/factory.mjs voice --file script.md [--job] [--resume <jobId>]
  node scripts/factory.mjs avatar --file script.md --face uploads/face.png [--person pro-host-f] [--aspect 9:16]
  node scripts/factory.mjs lipsync --image uploads/face.png --audio uploads/a.wav [--fps 25]
  node scripts/factory.mjs compose --face uploads/face.png --audio uploads/narration.wav [--fps 25]
  node scripts/factory.mjs voiceover --file script.md [--face uploads/face.png] [--voice-id default] [--emotion warm]
Options: --base <url> --dry-run --out <file.json> --force`);
  process.exit(code);
}

async function call(method, path, body) {
  const url = `${base}${path}`;
  if (dryRun) {
    return { dryRun: true, method, url, body };
  }
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { _raw: text }; }
  if (!res.ok) {
    const msg = json?.message || json?.error || text.slice(0, 500);
    throw new Error(`${method} ${path} -> ${res.status}: ${msg}`);
  }
  return json;
}

function readTextArg() {
  if (args.text) return String(args.text);
  if (args.file) return fs.readFileSync(String(args.file), "utf8");
  return "";
}

async function main() {
  if (!cmd || args.help) usage(cmd ? 0 : 1);
  let result;

  if (cmd === "voice") {
    if (args.resume) {
      result = await call("GET", `/api/tts/jobs/${encodeURIComponent(String(args.resume))}`);
    } else {
      const text = readTextArg();
      if (!text.trim()) throw new Error("voice 需要 --text 或 --file");
      const body = {
        markdown: text,
        voiceId: args["voice-id"] ? String(args["voice-id"]) : undefined,
        speed: args.speed ? Number(args.speed) : undefined,
        emotion: args.emotion ? String(args.emotion) : undefined,
        bgmMood: args.bgm && args.bgm !== "none" ? String(args.bgm) : undefined,
      };
      const path = args.job ? "/api/tts/voiceover/jobs" : "/api/tts/voiceover";
      result = await call("POST", path, body);
    }
  } else if (cmd === "avatar" || cmd === "voiceover-video") {
    const text = readTextArg();
    if (!text.trim()) throw new Error("avatar 需要 --text 或 --file");
    result = await call("POST", "/api/videogen/voiceover", {
      text,
      faceImage: args.face ? String(args.face) : undefined,
      person: args.person ? String(args.person) : undefined,
      outfit: args.outfit ? String(args.outfit) : undefined,
      scene: args.scene ? String(args.scene) : undefined,
      voiceId: args["voice-id"] ? String(args["voice-id"]) : undefined,
      aspectRatio: args.aspect ? String(args.aspect) : undefined,
      targetDurationSec: args.duration ? Number(args.duration) : undefined,
    });
  } else if (cmd === "lipsync") {
    const image = String(args.image || "");
    const audio = String(args.audio || "");
    if (!image || !audio) throw new Error("lipsync 需要 --image 和 --audio");
    result = await call("POST", "/api/videogen/lipsync", {
      image,
      audio,
      prompt: args.prompt ? String(args.prompt) : undefined,
      fps: args.fps ? Number(args.fps) : undefined,
      outputName: args.name ? String(args.name) : undefined,
    });
  } else if (cmd === "compose") {
    const face = String(args.face || args.image || "");
    const audio = String(args.audio || "");
    if (!face || !audio) throw new Error("compose 需要 --face 和 --audio（音频可先用 voice 子命令生成）");
    result = await call("POST", "/api/videogen/voiceover/compose", {
      faceImage: face,
      audio,
      prompt: args.prompt ? String(args.prompt) : undefined,
      fps: args.fps ? Number(args.fps) : undefined,
      outputName: args.name ? String(args.name) : undefined,
    });
  } else if (cmd === "voiceover") {
    const text = readTextArg();
    const face = String(args.face || args.image || "");
    if (!text.trim()) throw new Error("voiceover 需要 --text 或 --file");
    if (args.server) {
      // 服务端一键编排（单次请求）
      result = await call("POST", "/api/videogen/voiceover/run", {
        markdown: text,
        faceImage: face || undefined,
        voiceId: args["voice-id"] ? String(args["voice-id"]) : undefined,
        speed: args.speed ? Number(args.speed) : undefined,
        emotion: args.emotion ? String(args.emotion) : undefined,
        fps: args.fps ? Number(args.fps) : undefined,
        prompt: args.prompt ? String(args.prompt) : undefined,
        outputName: args.name ? String(args.name) : undefined,
      });
    } else {
      // CLI 侧串联：TTS ->（可选）compose
      const ttsBody = {
        markdown: text,
        voiceId: args["voice-id"] ? String(args["voice-id"]) : undefined,
        speed: args.speed ? Number(args.speed) : undefined,
        emotion: args.emotion ? String(args.emotion) : undefined,
        bgmMood: args.bgm && args.bgm !== "none" ? String(args.bgm) : undefined,
      };
      const tts = await call("POST", "/api/tts/voiceover", ttsBody);
      if (!face) {
        result = { kind: "voiceover-audio", tts };
      } else {
        const audioPath = dryRun ? "<TTS_OUTPUT: tts.audioPath|tts.url>" : (tts.audioPath || tts.url);
        if (!audioPath) throw new Error("TTS 未返回 audioPath/url，无法继续 lipsync");
        const composed = await call("POST", "/api/videogen/voiceover/compose", {
          faceImage: face,
          audio: audioPath,
          prompt: args.prompt ? String(args.prompt) : undefined,
          fps: args.fps ? Number(args.fps) : undefined,
          outputName: args.name ? String(args.name) : undefined,
        });
        result = { kind: "voiceover-full", tts, composed };
      }
    }
  } else {
    throw new Error(`未知子命令: ${cmd}`);
  }

  const out = JSON.stringify(result, null, 2);
  if (args.out) {
    fs.writeFileSync(String(args.out), out);
    console.log(`written: ${args.out}`);
  } else {
    console.log(out);
  }
}

main().catch((e) => {
  console.error(`❌ ${String(e?.message || e)}`);
  process.exit(1);
});
