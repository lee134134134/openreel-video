import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "../render/ffmpeg.utils";

export interface TextVerifyResult {
  ok: boolean;
  /** 0..1 */
  similarity: number;
  transcript: string;
  expected: string;
  issues: string[];
  backend?: string;
  skipped?: boolean;
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return Math.min(max, raw);
}

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

/** Normalize for comparison: keep CJK/letters/numbers, drop punctuation/whitespace/symbols. */
export function normalizeForCompare(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{Script=Han}\p{L}\p{N}]+/gu, "")
    .trim();
}

/** Character-level similarity (Dice coefficient on bigrams) with length guard. */
export function textSimilarity(expected: string, actual: string): number {
  const a = normalizeForCompare(expected);
  const b = normalizeForCompare(actual);
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length <= 6 || b.length <= 6) {
    if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length);
  }
  const bigrams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    const padded = ` ${s} `;
    for (let i = 0; i < padded.length - 1; i += 1) {
      const g = padded.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const aa = bigrams(a);
  const bb = bigrams(b);
  let inter = 0;
  let total = 0;
  for (const [, v] of aa) total += v;
  for (const [, v] of bb) total += v;
  for (const [g, av] of aa) {
    const bv = bb.get(g) ?? 0;
    inter += Math.min(av, bv);
  }
  return total === 0 ? 0 : (2 * inter) / total;
}

function findRepoRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, "services", "indextts2"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function pythonCandidates(cwd: string = process.cwd()): string[] {
  const out: string[] = [];
  const envPy = String(process.env.INDEXTTS2_VERIFY_PYTHON ?? "").trim();
  if (envPy) out.push(envPy);
  // Common layouts: cwd=repo root, cwd=apps/server, or cwd=apps; cwd can also
  // live outside the repo (unit tests, packaged installs).
  const rels = [
    "services/indextts2/.venv/bin/python",
    "../services/indextts2/.venv/bin/python",
    "../../services/indextts2/.venv/bin/python",
  ];
  for (const rel of rels) {
    const p = path.resolve(cwd, rel);
    if (fs.existsSync(p)) out.push(p);
  }
  const root = findRepoRoot(cwd);
  if (root) {
    const local = path.join(root, "services", "indextts2", ".venv", "bin", "python");
    if (fs.existsSync(local)) out.push(local);
  }
  // Optional sibling stack (e.g. FastMetal checked out next to this repo).
  const fastmetalHome = String(process.env.FASTMETAL_HOME ?? "").trim();
  if (fastmetalHome) {
    const py = path.join(fastmetalHome, ".venv", "bin", "python");
    if (fs.existsSync(py)) out.push(py);
  }
  out.push("python3");
  return [...new Set(out)];
}

async function transcribeWithPython(audioPath: string): Promise<{ transcript: string; backend: string } | null> {
  const model = String(process.env.INDEXTTS2_VERIFY_MODEL ?? "mlx-community/whisper-small-mlx").trim();
  const lang = String(process.env.INDEXTTS2_VERIFY_LANG ?? "zh").trim();
  const timeoutSec = Math.max(30, Math.floor(envNumber("INDEXTTS2_VERIFY_TIMEOUT_SEC", 180, 30, 900)));
  const hfEndpoint = String(process.env.HF_ENDPOINT ?? "https://hf-mirror.com").trim();
  const script = `
import json, os, sys
audio = sys.argv[1]
model = sys.argv[2]
lang = sys.argv[3]
hf_endpoint = sys.argv[4] if len(sys.argv) > 4 else ''
if hf_endpoint:
    os.environ.setdefault('HF_ENDPOINT', hf_endpoint)
# Try mlx_whisper (Apple Silicon, preferred on M6)
try:
    import mlx_whisper
    out = mlx_whisper.transcribe(audio, path_or_hf_repo=model, language=lang if lang else None)
    text = (out.get('text') or '').strip()
    print(json.dumps({'ok':True,'transcript':text,'backend':'mlx_whisper'}))
    raise SystemExit(0)
except Exception as e:
    err = str(e)
# Try faster_whisper
try:
    from faster_whisper import WhisperModel
    m = WhisperModel(model if '/' not in model else 'small', device='cpu', compute_type='int8')
    segs, _ = m.transcribe(audio, language=lang if lang else None)
    text = ''.join(s.text for s in segs).strip()
    print(json.dumps({'ok':True,'transcript':text,'backend':'faster_whisper'}))
    raise SystemExit(0)
except Exception as e2:
    print(json.dumps({'ok':False,'error':err + ' | ' + str(e2)}))
    raise SystemExit(2)
`;
  for (const py of pythonCandidates()) {
    try {
      const res = await run(["-c", script, audioPath, model, lang, hfEndpoint], { command: py, timeoutSec });
      const line = (res.stdout || "").trim().split(/\n/).filter(Boolean).pop() ?? "";
      if (!line) continue;
      const parsed = JSON.parse(line) as { ok?: boolean; transcript?: string; backend?: string; error?: string };
      if (parsed.ok && typeof parsed.transcript === "string") {
        return { transcript: parsed.transcript, backend: parsed.backend || "python" };
      }
    } catch {
      // try next python
    }
  }
  return null;
}

export function verifyEnabled(): boolean {
  return envFlag("INDEXTTS2_VERIFY_ASR", true);
}

export function verifyMinSimilarity(): number {
  return envNumber("INDEXTTS2_VERIFY_MIN_SIMILARITY", 0.58, 0.1, 1);
}

/**
 * Verify synthesized audio content against expected text.
 * Uses local ASR (mlx_whisper preferred on M6). When enabled but no ASR backend
 * is available, returns ok=false with an actionable issue so bad audio is not
 * silently accepted.
 */
export async function verifySegmentText(audioPath: string, expectedText: string): Promise<TextVerifyResult> {
  const expected = String(expectedText ?? "").trim();
  if (!verifyEnabled()) {
    return { ok: true, similarity: 1, transcript: "", expected, issues: [], skipped: true };
  }
  if (!expected) {
    return { ok: true, similarity: 1, transcript: "", expected, issues: [], skipped: true };
  }
  const transcribed = await transcribeWithPython(audioPath);
  if (!transcribed) {
    return {
      ok: false,
      similarity: 0,
      transcript: "",
      expected,
      issues: [
        "asr-unavailable: 未找到可用本地 ASR（需 mlx_whisper 或 faster_whisper）。M6 推荐在 services/indextts2 原生 venv 执行 `pip install mlx-whisper`（需用户确认）；临时跳过可设 INDEXTTS2_VERIFY_ASR=0（不推荐）。",
      ],
      skipped: false,
    };
  }
  const transcript = String(transcribed.transcript ?? "").trim();
  const similarity = textSimilarity(expected, transcript);
  const minSim = verifyMinSimilarity();
  const expN = normalizeForCompare(expected).length;
  const actN = normalizeForCompare(transcript).length;
  const lengthRatio = expN === 0 ? 1 : actN / expN;
  const issues: string[] = [];
  if (similarity < minSim) {
    issues.push(`text-mismatch: 转写相似度 ${similarity.toFixed(3)} < ${minSim.toFixed(2)}，疑似错读/漏读/幻觉`);
  }
  if (expN >= 12 && lengthRatio < 0.45) {
    issues.push(`transcript-too-short: 转写长度比 ${lengthRatio.toFixed(2)}（${actN}/${expN}），疑似漏读/截断`);
  }
  if (expN >= 12 && lengthRatio > 1.8) {
    issues.push(`transcript-too-long: 转写长度比 ${lengthRatio.toFixed(2)}（${actN}/${expN}），疑似幻觉/重复`);
  }
  return {
    ok: issues.length === 0,
    similarity,
    transcript,
    expected,
    issues,
    backend: transcribed.backend,
    skipped: false,
  };
}
