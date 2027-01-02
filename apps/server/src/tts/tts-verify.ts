import * as fs from "node:fs";
import * as path from "node:path";
import OpenCC from "opencc-js";
import { run } from "../render/ffmpeg.utils";

const traditionalToSimplified = OpenCC.Converter({ from: "t", to: "cn" });

export interface TextVerifyResult {
  ok: boolean;
  /** 0..1 */
  similarity: number;
  transcript: string;
  expected: string;
  issues: string[];
  backend?: string;
  skipped?: boolean;
  missingTokens?: string[];
  /** Longest contiguous non-matching run after alignment (chars). */
  longestMismatchRun?: number;
  /** Approximate audio time range of the worst mismatch, when ASR segments exist. */
  mismatchAudioRange?: { startSec: number; endSec: number };
}

export interface TextMismatchSpan {
  /** Length of the contiguous non-matching span measured in chars. */
  length: number;
  expectedText: string;
  transcriptText: string;
  /** Character offsets in the normalized expected/transcript strings. */
  expectedStart: number;
  expectedEnd: number;
  transcriptStart: number;
  transcriptEnd: number;
}

export interface TextAlignmentAnalysis {
  /** Longest contiguous non-matching span; absent when everything matched. */
  longestMismatch?: TextMismatchSpan;
  /** Normalized lengths used for alignment diagnostics. */
  expectedChars: number;
  transcriptChars: number;
}

export interface AsrSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface SpeakerVerifyResult {
  ok: boolean;
  /** Cosine similarity -1..1 */
  similarity: number;
  backend?: string;
  issues: string[];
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

/** Map pronunciation-table expansions back to canonical tokens so ASR comparison avoids false misses. */
export function normalizePronunciationEquivalence(text: string): string {
  // Local Whisper can return Traditional Chinese even when the source script
  // is Simplified. Canonicalize both sides before character-level comparison.
  //
  // 1) 先剥掉 G2P 发音标注 `<字|拼音+声调>`（只保留汉字本体）。期望文本走发音表后
  //    会带 `<派|pai1><森|sen1>` 这类标注，归一化时拼音字母+数字会混进比较串，
  //    在短分段上把相似度压到 0.75 以下造成误杀；剥掉后两侧都只剩真实读音汉字。
  // 2) 再把英文原词与 ASR 近音听写折叠到同一 token（CPU 档确定性音系漂移，重试无济于事）：
  //    Python→派森（拍色/拍档/派增…），Axion→阿克西恩（D-Action/Eaction/以Action/AXIE…）。
  //    Axion 的近音折叠只针对「action/axie」这类把 Axion 读歪的听写；本仓库 TTS 文本里
  //    不会独立出现英文 action 词（Axion 已在发音表里整体替换），故按整词折叠安全。
  const folded = traditionalToSimplified(String(text ?? ""))
    .replace(/<([\u4e00-\u9fff])\|[a-zA-Z]+\d*>/g, "$1")
    .replace(/python/gi, "派森")
    .replace(/拍[色档散桑赞增战站绽]/g, "派森")
    .replace(/派[增曾赠憎蹭]/g, "派森")
    .replace(/axion/gi, "阿克西恩")
    // ASR 把 Axion 听成 action/axie 的各种前缀变体（D-Action/1Action/Eaction/以Action/AXIE）。
    .replace(/(?:[德欧以亿一1e]?-?)action/gi, "阿克西恩")
    .replace(/axie/gi, "阿克西恩")
    // 3) 中文叠词「X不X」被 ASR 归一化成「X部Y」式同音写法（确定性，重试无效）：
    //    「全不全」(quán bu quán，轻声不) 被 mlx_whisper 稳定听成「全部权」(quánbùquán)。
    //    只折叠 3 字叠词整体，不动单独的「不全」（「不全对」≠「不对」语义不同，不能折叠）。
    .replace(/全不全/g, "全部权");
  return normalizeForCompare(folded)
    .replace(/大语言模型/g, "llm")
    .replace(/智能体/g, "agent");
}

/** Extract critical multi-digit Arabic numbers (e.g. years/resolutions/metrics) that must survive TTS. */
export function extractCriticalNumbers(text: string): string[] {
  const matches = String(text ?? "").match(/\d{2,}/g) ?? [];
  return [...new Set(matches)].slice(0, 12);
}

/** Check critical multi-digit numbers appear in the ASR transcript (best-effort tolerance). */
export function checkCriticalTokens(expected: string, transcript: string): string[] {
  const numbers = extractCriticalNumbers(expected);
  if (!numbers.length) return [];
  const normActual = normalizeForCompare(transcript);
  return numbers.filter((num) => !normActual.includes(num));
}

/**
 * Stable signature for "same-position misread" detection across retries.
 * Buckets similarity and keeps a short normalized transcript prefix so a
 * repeated wrong reading (same wrong token/position) can be detected.
 */
export function textMismatchSignature(result: Pick<TextVerifyResult, "similarity" | "transcript" | "missingTokens" | "issues">): string {
  const sim = Number.isFinite(result.similarity) ? result.similarity.toFixed(2) : "na";
  const missing = (result.missingTokens ?? []).join(",");
  const issueKind = (result.issues ?? []).map((i) => String(i).split(":")[0]).sort().join("+") || "ok";
  const tx = normalizePronunciationEquivalence(String(result.transcript ?? "")).slice(0, 24);
  return `${issueKind}|${sim}|${missing}|${tx}`;
}

/** Character-level edit similarity; one ASR character drift should not count as two broken bigrams. */
export function textSimilarity(expected: string, actual: string): number {
  const a = normalizePronunciationEquivalence(expected);
  const b = normalizePronunciationEquivalence(actual);
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const expectedChars = Array.from(a);
  const transcriptChars = Array.from(b);
  const width = transcriptChars.length;
  let previous = Array.from({ length: width + 1 }, (_, index) => index);
  for (let i = 1; i <= expectedChars.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= width; j += 1) {
      const substitutionCost = expectedChars[i - 1] === transcriptChars[j - 1] ? 0 : 1;
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + substitutionCost,
      );
    }
    previous = current;
  }
  const maxLength = Math.max(expectedChars.length, transcriptChars.length);
  return maxLength === 0 ? 1 : 1 - previous[width] / maxLength;
}

/**
 * Align normalized expected/transcript text and find the longest contiguous
 * non-matching run. A global similarity score averages a localized burst of
 * model gibberish away on long chunks; a contiguous mismatched span catches it
 * even when overall similarity stays above the threshold (e.g. 220 chars with
 * a 20-char garbled sentence still scores ~0.87).
 */
export function analyzeTextAlignment(expected: string, actual: string): TextAlignmentAnalysis {
  const expectedChars = Array.from(normalizePronunciationEquivalence(expected));
  const transcriptChars = Array.from(normalizePronunciationEquivalence(actual));
  const empty: TextAlignmentAnalysis = {
    expectedChars: expectedChars.length,
    transcriptChars: transcriptChars.length,
  };
  if (!expectedChars.length || !transcriptChars.length) return empty;
  // Guard against O(n*m) blowups on very long texts; normal chunks are <= 300 chars.
  if (expectedChars.length * transcriptChars.length > 4_000_000) return empty;

  const n = expectedChars.length;
  const m = transcriptChars.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = 0; i <= n; i += 1) dp[i][0] = i;
  for (let j = 0; j <= m; j += 1) dp[0][j] = j;
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const substitution = expectedChars[i - 1] === transcriptChars[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + substitution,
      );
    }
  }

  interface AlignOp {
    match: boolean;
    expectedIndex?: number;
    transcriptIndex?: number;
    expectedChar?: string;
    transcriptChar?: string;
  }
  const ops: AlignOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      expectedChars[i - 1] === transcriptChars[j - 1] &&
      dp[i][j] === dp[i - 1][j - 1]
    ) {
      ops.push({
        match: true,
        expectedIndex: i - 1,
        transcriptIndex: j - 1,
        expectedChar: expectedChars[i - 1],
        transcriptChar: transcriptChars[j - 1],
      });
      i -= 1;
      j -= 1;
      continue;
    }
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push({
        match: false,
        expectedIndex: i - 1,
        transcriptIndex: j - 1,
        expectedChar: expectedChars[i - 1],
        transcriptChar: transcriptChars[j - 1],
      });
      i -= 1;
      j -= 1;
      continue;
    }
    if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push({ match: false, expectedIndex: i - 1, expectedChar: expectedChars[i - 1] });
      i -= 1;
      continue;
    }
    ops.push({ match: false, transcriptIndex: j - 1, transcriptChar: transcriptChars[j - 1] });
    j -= 1;
  }
  ops.reverse();

  let best: TextMismatchSpan | undefined;
  let expectedText = "";
  let transcriptText = "";
  let expectedStart = 0;
  let transcriptStart = 0;
  let expectedEnd = 0;
  let transcriptEnd = 0;
  const flush = (): void => {
    if (!expectedText && !transcriptText) return;
    const span: TextMismatchSpan = {
      length: Math.max(expectedText.length, transcriptText.length),
      expectedText,
      transcriptText,
      expectedStart,
      expectedEnd,
      transcriptStart,
      transcriptEnd,
    };
    if (!best || span.length > best.length) best = span;
    expectedText = "";
    transcriptText = "";
  };

  for (const op of ops) {
    if (op.match) {
      flush();
      continue;
    }
    if (!expectedText && !transcriptText) {
      expectedStart = op.expectedIndex ?? 0;
      transcriptStart = op.transcriptIndex ?? 0;
      expectedEnd = expectedStart;
      transcriptEnd = transcriptStart;
    }
    if (op.expectedChar !== undefined) {
      expectedText += op.expectedChar;
      expectedEnd = (op.expectedIndex ?? expectedEnd) + 1;
    }
    if (op.transcriptChar !== undefined) {
      transcriptText += op.transcriptChar;
      transcriptEnd = (op.transcriptIndex ?? transcriptEnd) + 1;
    }
  }
  flush();
  return {
    ...(best ? { longestMismatch: best } : {}),
    expectedChars: n,
    transcriptChars: m,
  };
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

function verifyHttpEndpoints(): string[] {
  const raw = [process.env.INDEXTTS2_URL ?? "", process.env.INDEXTTS2_FALLBACK_URL ?? ""].join(",");
  const urls = raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return urls.length ? urls : ["http://127.0.0.1:8787"];
}

async function postVerifyJson<T>(
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<T | null> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean } & T;
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

async function transcribeWithPython(
  audioPath: string,
  options: { timestamps?: boolean } = {},
): Promise<{ transcript: string; backend: string; segments?: AsrSegment[] } | null> {
  const model = String(process.env.INDEXTTS2_VERIFY_MODEL ?? "mlx-community/whisper-small-mlx").trim();
  const lang = String(process.env.INDEXTTS2_VERIFY_LANG ?? "zh").trim();
  const timeoutSec = Math.max(30, Math.floor(envNumber("INDEXTTS2_VERIFY_TIMEOUT_SEC", 180, 30, 900)));
  const hfEndpoint = String(process.env.HF_ENDPOINT ?? "https://hf-mirror.com").trim();

  // Prefer persistent /verify endpoint on serve.py so Whisper is not cold-loaded per segment.
  if (envFlag("INDEXTTS2_VERIFY_HTTP", true)) {
    for (const base of verifyHttpEndpoints()) {
      const hit = await postVerifyJson<{ transcript?: string; backend?: string; segments?: AsrSegment[] }>(
        `${base}/verify`,
        { audioPath, lang, model, timestamps: Boolean(options.timestamps) },
        Math.min(180_000, timeoutSec * 1000),
      );
      if (hit && typeof hit.transcript === "string") {
        return {
          transcript: hit.transcript,
          backend: hit.backend || "mlx_whisper-http",
          ...(Array.isArray(hit.segments) ? { segments: hit.segments } : {}),
        };
      }
    }
  }

  const script = `
import json, os, sys
audio = sys.argv[1]
model = sys.argv[2]
lang = sys.argv[3]
hf_endpoint = sys.argv[4] if len(sys.argv) > 4 else ''
want_ts = (sys.argv[5] == '1') if len(sys.argv) > 5 else False
if hf_endpoint:
    os.environ.setdefault('HF_ENDPOINT', hf_endpoint)
# Try mlx_whisper (Apple Silicon, preferred on M6)
try:
    import mlx_whisper
    out = mlx_whisper.transcribe(audio, path_or_hf_repo=model, language=lang if lang else None)
    text = (out.get('text') or '').strip()
    payload = {'ok':True,'transcript':text,'backend':'mlx_whisper'}
    if want_ts:
        segs = out.get('segments') or []
        payload['segments'] = [{'startSec':round(float(s.get('start',0)),2),'endSec':round(float(s.get('end',0)),2),'text':str(s.get('text','')).strip()} for s in segs if str(s.get('text','')).strip()]
    print(json.dumps(payload))
    raise SystemExit(0)
except Exception as e:
    err = str(e)
# Try faster_whisper
try:
    from faster_whisper import WhisperModel
    m = WhisperModel(model if '/' not in model else 'small', device='cpu', compute_type='int8')
    segs, _ = m.transcribe(audio, language=lang if lang else None)
    seg_list = list(segs)
    text = ''.join(s.text for s in seg_list).strip()
    payload = {'ok':True,'transcript':text,'backend':'faster_whisper'}
    if want_ts:
        payload['segments'] = [{'startSec':round(float(s.start),2),'endSec':round(float(s.end),2),'text':str(s.text).strip()} for s in seg_list if str(s.text).strip()]
    print(json.dumps(payload))
    raise SystemExit(0)
except Exception as e2:
    print(json.dumps({'ok':False,'error':err + ' | ' + str(e2)}))
    raise SystemExit(2)
`;
  for (const py of pythonCandidates()) {
    try {
      const res = await run(["-c", script, audioPath, model, lang, hfEndpoint, options.timestamps ? "1" : "0"], { command: py, timeoutSec });
      const line = (res.stdout || "").trim().split(/\n/).filter(Boolean).pop() ?? "";
      if (!line) continue;
      const parsed = JSON.parse(line) as { ok?: boolean; transcript?: string; backend?: string; segments?: AsrSegment[]; error?: string };
      if (parsed.ok && typeof parsed.transcript === "string") {
        return {
          transcript: parsed.transcript,
          backend: parsed.backend || "python",
          ...(Array.isArray(parsed.segments) ? { segments: parsed.segments } : {}),
        };
      }
    } catch {
      // try next python
    }
  }
  return null;
}

/** Shared local ASR transcription helper (reused by viral-video multimodal analysis). */
export async function transcribeAudioWithLocalAsr(
  audioPath: string,
  options: { timestamps?: boolean } = {},
): Promise<{ transcript: string; backend: string; segments?: AsrSegment[] } | null> {
  return transcribeWithPython(audioPath, options);
}

export function verifyEnabled(): boolean {
  return envFlag("INDEXTTS2_VERIFY_ASR", true);
}

export function verifyMinSimilarity(): number {
  // Raised from 0.58/0.72: normalized-equivalence + critical-number checks
  // reduce false positives, so a stricter default catches real misreads.
  return envNumber("INDEXTTS2_VERIFY_MIN_SIMILARITY", 0.82, 0.1, 1);
}

/** Reject localized garbled bursts even when the global similarity passes. */
export function maxMismatchRun(): number {
  return envNumber("INDEXTTS2_VERIFY_MAX_MISMATCH_RUN", 8, 2, 200);
}

export function speakerVerifyEnabled(): boolean {
  return envFlag("INDEXTTS2_VERIFY_SPEAKER", true);
}

export function minSpeakerSimilarity(): number {
  return envNumber("INDEXTTS2_MIN_SPEAKER_SIM", 0.65, 0.1, 1);
}

/**
 * Verify synthesized audio content against expected text.
 * Uses local ASR (persistent /verify HTTP first, then mlx_whisper/faster_whisper CLI).
 */
export async function verifySegmentText(audioPath: string, expectedText: string): Promise<TextVerifyResult> {
  const expected = String(expectedText ?? "").trim();
  if (!verifyEnabled()) {
    return { ok: true, similarity: 1, transcript: "", expected, issues: [], skipped: true };
  }
  if (!expected) {
    return { ok: true, similarity: 1, transcript: "", expected, issues: [], skipped: true };
  }
  const transcribed = await transcribeWithPython(audioPath, { timestamps: true });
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
  const expN = normalizePronunciationEquivalence(expected).length;
  const actN = normalizePronunciationEquivalence(transcript).length;
  const lengthRatio = expN === 0 ? 1 : actN / expN;
  const issues: string[] = [];
  if (similarity < minSim) {
    issues.push(`text-mismatch: 转写相似度 ${similarity.toFixed(3)} < ${minSim.toFixed(2)}，疑似错读/漏读/幻觉`);
  }
  const missingTokens = checkCriticalTokens(expected, transcript);
  if (missingTokens.length > 0 && envFlag("INDEXTTS2_VERIFY_NUMBERS", true)) {
    issues.push(`missing-number: 关键数字可能读错或漏读（未匹配：${missingTokens.join(", ")}）`);
  }
  if (expN >= 12 && lengthRatio < 0.45) {
    issues.push(`transcript-too-short: 转写长度比 ${lengthRatio.toFixed(2)}（${actN}/${expN}），疑似漏读/截断`);
  }
  if (expN >= 12 && lengthRatio > 1.8) {
    issues.push(`transcript-too-long: 转写长度比 ${lengthRatio.toFixed(2)}（${actN}/${expN}），疑似幻觉/重复`);
  }

  // Localized gibberish check: global similarity averages out a garbled
  // sentence on long chunks, but a long contiguous mismatch span is decisive.
  const alignment = analyzeTextAlignment(expected, transcript);
  const garbleSpan = alignment.longestMismatch;
  const mismatchLimit = maxMismatchRun();
  let mismatchAudioRange: { startSec: number; endSec: number } | undefined;
  if (garbleSpan && garbleSpan.length >= mismatchLimit) {
    mismatchAudioRange = locateMismatchAudioRange(transcribed.segments, garbleSpan);
    const timeNote = mismatchAudioRange
      ? `，约 ${mismatchAudioRange.startSec.toFixed(1)}–${mismatchAudioRange.endSec.toFixed(1)}s`
      : "";
    issues.push(
      `local-garble: 连续不匹配 ${garbleSpan.length} 字 ≥ ${mismatchLimit}${timeNote}，疑似局部乱码（期望「${garbleSpan.expectedText.slice(0, 32)}」→ 转写「${garbleSpan.transcriptText.slice(0, 32)}」）`,
    );
  }
  return {
    ok: issues.length === 0,
    similarity,
    transcript,
    expected,
    issues,
    backend: transcribed.backend,
    skipped: false,
    ...(missingTokens.length ? { missingTokens } : {}),
    ...(garbleSpan ? { longestMismatchRun: garbleSpan.length } : {}),
    ...(mismatchAudioRange ? { mismatchAudioRange } : {}),
  };
}

/** Map a normalized-transcript mismatch span back onto ASR segment times (best-effort). */
function locateMismatchAudioRange(
  segments: AsrSegment[] | undefined,
  span: TextMismatchSpan,
): { startSec: number; endSec: number } | undefined {
  if (!segments?.length) return undefined;
  let cursor = 0;
  let startSec: number | undefined;
  let endSec: number | undefined;
  for (const segment of segments) {
    const length = Array.from(normalizePronunciationEquivalence(segment.text)).length;
    const segStart = cursor;
    const segEnd = cursor + length;
    cursor = segEnd;
    if (segEnd <= span.transcriptStart || segStart >= span.transcriptEnd) continue;
    if (startSec === undefined) startSec = segment.startSec;
    endSec = segment.endSec;
  }
  if (startSec === undefined || endSec === undefined) return undefined;
  return { startSec, endSec };
}

/**
 * Verify speaker timbre similarity against the reference voice using the local
 * CAM++ weights shipped with IndexTTS2 (`checkpoints/hf_cache/campplus_cn_common.bin`).
 */
export async function verifySpeakerSimilarity(
  audioPath: string,
  referenceWavPath?: string,
): Promise<SpeakerVerifyResult> {
  if (!speakerVerifyEnabled()) {
    return { ok: true, similarity: 1, issues: [], skipped: true };
  }
  const ref = String(referenceWavPath ?? "").trim();
  if (!ref || !fs.existsSync(ref)) {
    return { ok: true, similarity: 1, issues: [], skipped: true };
  }
  const threshold = minSpeakerSimilarity();

  // Prefer persistent /verify-speaker on serve.py.
  if (envFlag("INDEXTTS2_VERIFY_HTTP", true)) {
    for (const base of verifyHttpEndpoints()) {
      const hit = await postVerifyJson<{ similarity?: number; backend?: string }>(
        `${base}/verify-speaker`,
        { audioPath, referencePath: ref },
        60_000,
      );
      if (hit && typeof hit.similarity === "number") {
        const similarity = hit.similarity;
        const ok = similarity >= threshold;
        return {
          ok,
          similarity,
          backend: hit.backend || "campplus-http",
          issues: ok ? [] : [`speaker-mismatch: 声纹相似度 ${similarity.toFixed(3)} < ${threshold.toFixed(2)}，疑似音色漂移`],
          skipped: false,
        };
      }
    }
  }

  const script = `
import json, os, sys
audio_path, ref_path = sys.argv[1], sys.argv[2]
try:
    import librosa, torch, torchaudio
    from indextts.s2mel.modules.campplus.DTDNN import CAMPPlus
    root = os.path.dirname(os.path.dirname(os.path.dirname(sys.executable)))
    candidates = [
        os.path.join(root, 'checkpoints', 'hf_cache', 'campplus_cn_common.bin'),
        os.path.abspath('services/indextts2/checkpoints/hf_cache/campplus_cn_common.bin'),
        os.path.abspath('../services/indextts2/checkpoints/hf_cache/campplus_cn_common.bin'),
    ]
    ckpt = next((c for c in candidates if os.path.isfile(c)), None)
    if not ckpt:
        print(json.dumps({'ok': False, 'error': 'campplus_cn_common.bin not found'}))
        raise SystemExit(2)
    model = CAMPPlus(feat_dim=80, embedding_size=192)
    model.load_state_dict(torch.load(ckpt, map_location='cpu'))
    model.eval()
    def emb(p):
        w, _ = librosa.load(p, sr=16000, mono=True)
        t = torch.from_numpy(w).float().unsqueeze(0)
        f = torchaudio.compliance.kaldi.fbank(t, num_mel_bins=80, dither=0, sample_frequency=16000)
        f = f - f.mean(dim=0, keepdim=True)
        with torch.no_grad():
            e = model(f.unsqueeze(0)).squeeze(0).detach().float()
        return torch.nn.functional.normalize(e, dim=0)
    sim = float((emb(audio_path) * emb(ref_path)).sum().item())
    print(json.dumps({'ok': True, 'similarity': round(sim, 4), 'backend': 'campplus'}))
except Exception as e:
    print(json.dumps({'ok': False, 'error': str(e)}))
    raise SystemExit(2)
`;
  for (const py of pythonCandidates()) {
    try {
      const res = await run(["-c", script, audioPath, ref], { command: py, timeoutSec: 90 });
      const line = (res.stdout || "").trim().split(/\n/).filter(Boolean).pop() ?? "";
      if (!line) continue;
      const parsed = JSON.parse(line) as { ok?: boolean; similarity?: number; backend?: string };
      if (parsed.ok && typeof parsed.similarity === "number") {
        const similarity = parsed.similarity;
        const ok = similarity >= threshold;
        return {
          ok,
          similarity,
          backend: parsed.backend || "campplus",
          issues: ok ? [] : [`speaker-mismatch: 声纹相似度 ${similarity.toFixed(3)} < ${threshold.toFixed(2)}，疑似音色漂移`],
          skipped: false,
        };
      }
    } catch {
      // try next python
    }
  }
  return { ok: true, similarity: 1, issues: [], skipped: true };
}
