/**
 * 爆款复刻的共享类型与严格校验。
 *
 * LLM 输出不可信：所有 JSON 先经过这里的归一化与边界约束，非法时抛错由
 * 调用方降级到确定性模板，避免脏数据进入 SQLite 或下游分镜流水线。
 */
import type { SkillInput, VideogenPlan, VideogenScenePlan } from "@openreel/plugin-sdk";

export type ReferencePacing = "fast" | "medium" | "slow";

export interface ReferenceRhythmBeat {
  index: number;
  startSec: number;
  durationSec: number;
  /** hook / setup / build / turn / payoff / cta / transition ... */
  role: string;
  /** 这一拍发生了什么（画面/信息/情绪）。 */
  beat: string;
  /** 该拍的卡片/镜头运动。 */
  camera?: string;
  /** 0..1 张力。 */
  tension: number;
}

export interface ReferenceCameraMove {
  atSec?: number;
  move: string;
  purpose?: string;
}

export interface ReferenceTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ReferenceAnalysisPayload {
  title: string;
  projectId?: string;
  summary: string;
  hook: string;
  pacing: ReferencePacing;
  rhythm: ReferenceRhythmBeat[];
  cameraMoves: ReferenceCameraMove[];
  retentionTricks: string[];
  tags: string[];
  /** 可复刻公式：把钩子、节奏、结构与 CTA 压缩成一句可执行模板。 */
  replicationFormula?: string;
  /** P1-5: ASR transcript (when videoPath provided and local ASR available). */
  transcript?: string;
  transcriptSegments?: ReferenceTranscriptSegment[];
  /** P1-5: extracted keyframe/contact-sheet paths (relative to dataDir or absolute). */
  contactSheetPath?: string;
  keyframePaths?: string[];
}

export interface ReferenceAnalysis extends ReferenceAnalysisPayload {
  id: string;
  sourceKind: "text" | "video";
  sourceRef?: string;
  durationSec?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AnalyzeReferenceInput {
  projectId?: string;
  title?: string;
  /** 文案、字幕或转写文本。 */
  text?: string;
  /** 本地参考视频路径（绝对路径或 /api/files/...）。 */
  videoPath?: string;
  tags?: string[];
  /** Active creative skills (auto-filled from the remix workflow when omitted). */
  skills?: SkillInput[];
}

export interface RemixInput {
  projectId?: string;
  analysisId: string;
  topic: string;
  title?: string;
  sceneCount?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:5";
  /** Active creative skills (auto-filled from the remix workflow when omitted). */
  skills?: SkillInput[];
}

const PACING = new Set<ReferencePacing>(["fast", "medium", "slow"]);
const ASPECTS = new Set(["16:9", "9:16", "1:1", "4:5"]);
const FPS = new Set([24, 30, 60]);
const RESOLUTIONS = new Set([480, 720, 1080, 2160]);

function asString(value: unknown, fallback = "", max = 2000): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : fallback;
}

function asNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function stringArray(value: unknown, maxItems = 12, maxLen = 120): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asString(item, "", maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function extractJson(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = fenced ?? content.match(/\{[\s\S]*\}/)?.[0];
  if (!candidate) throw new Error("LLM 响应中没有 JSON");
  return JSON.parse(candidate) as unknown;
}

export function parseReferenceJson(content: string): unknown {
  return extractJson(content);
}

/** 归一化 LLM 的爆款复刻拆解结果；缺少节奏骨架时抛错（调用方降级）。 */
export function normalizeAnalysisPayload(raw: unknown, fallbackTitle: string): ReferenceAnalysisPayload {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawRhythm = Array.isArray(obj.rhythm) ? obj.rhythm : Array.isArray(obj.beats) ? obj.beats : [];
  const rhythm: ReferenceRhythmBeat[] = [];
  let cursor = 0;
  rawRhythm.slice(0, 30).forEach((item, position) => {
    const beat = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const durationSec = asNumber(beat.durationSec ?? beat.duration, 3, 0.3, 120);
    const startSec = asNumber(beat.startSec ?? beat.start, cursor, 0, 24 * 3600);
    const description = asString(beat.beat ?? beat.description ?? beat.action, "", 400);
    if (!description) return;
    rhythm.push({
      index: position,
      startSec,
      durationSec,
      role: asString(beat.role, position === 0 ? "hook" : "build", 30).toLowerCase(),
      beat: description,
      camera: asString(beat.camera ?? beat.cameraMove, "", 200) || undefined,
      tension: asNumber(beat.tension, Math.min(1, 0.2 + position * 0.1), 0, 1),
    });
    cursor = startSec + durationSec;
  });
  if (!rhythm.length) throw new Error("爆款复刻拆解结果缺少分镜节奏（rhythm）");

  const cameraMoves: ReferenceCameraMove[] = (Array.isArray(obj.cameraMoves) ? obj.cameraMoves : [])
    .slice(0, 30)
    .flatMap((item) => {
      if (typeof item === "string") return [{ move: item.slice(0, 200) }];
      const move = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const name = asString(move.move ?? move.name, "", 200);
      if (!name) return [];
      const at = Number(move.atSec ?? move.at);
      return [{ atSec: Number.isFinite(at) ? Math.max(0, at) : undefined, move: name, purpose: asString(move.purpose, "", 200) || undefined }];
    });

  const pacingRaw = asString(obj.pacing, "medium", 20).toLowerCase();
  const pacing = (PACING.has(pacingRaw as ReferencePacing) ? pacingRaw : "medium") as ReferencePacing;

  return {
    title: asString(obj.title, fallbackTitle, 160) || fallbackTitle,
    summary: asString(obj.summary, "", 1500),
    hook: asString(obj.hook, rhythm[0]?.beat ?? "", 500),
    pacing,
    rhythm,
    cameraMoves: cameraMoves.length ? cameraMoves : rhythm.flatMap((beat) => (beat.camera ? [{ atSec: beat.startSec, move: beat.camera }] : [])),
    retentionTricks: stringArray(obj.retentionTricks ?? obj.tricks),
    tags: stringArray(obj.tags, 10, 40),
    replicationFormula: asString(obj.replicationFormula ?? obj.formula, "", 600) || undefined,
  };
}

/** 无 LLM / LLM 失败时的确定性爆款复刻拆解：按文本句子或切点均匀分拍。 */
export function buildDeterministicAnalysis(input: {
  title: string;
  text?: string;
  durationSec?: number;
  cuts?: number[];
}): ReferenceAnalysisPayload {
  const sentences = String(input.text ?? "")
    .split(/(?<=[。！？!?；;.])\s*|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1)
    .slice(0, 24);

  const cuts = (input.cuts ?? []).filter((t) => Number.isFinite(t) && t >= 0).slice(0, 20);
  const total = input.durationSec && input.durationSec > 0 ? input.durationSec : Math.max(6, sentences.length * 3 || 12);
  const roles = ["hook", "setup", "build", "turn", "payoff", "cta"];
  const cameras = ["快速推近", "卡片上滑", "横向平移", "轻微手持跟拍", "缓慢拉远", "定格强调"];

  const boundaries = cuts.length >= 2 ? cuts : sentences.length >= 2
    ? sentences.map((_, i) => (total / sentences.length) * i)
    : Array.from({ length: 4 }, (_, i) => (total / 4) * i);

  const rhythm: ReferenceRhythmBeat[] = boundaries.map((start, position) => {
    const next = boundaries[position + 1] ?? total;
    const durationSec = Math.max(0.5, Math.round((next - start) * 10) / 10);
    return {
      index: position,
      startSec: Math.round(start * 10) / 10,
      durationSec,
      role: roles[Math.min(roles.length - 1, Math.floor((position / Math.max(1, boundaries.length)) * roles.length))],
      beat: sentences[position] ?? `第 ${position + 1} 拍：信息推进`,
      camera: cameras[position % cameras.length],
      tension: Math.min(1, Math.round((0.2 + position * 0.15) * 100) / 100),
    };
  });

  return {
    title: input.title,
    summary: sentences.slice(0, 3).join(" ") || `参考片段共 ${Math.round(total)} 秒，按 ${rhythm.length} 拍拆解。`,
    hook: sentences[0] ?? rhythm[0]?.beat ?? "",
    pacing: rhythm.length >= 6 ? "fast" : rhythm.length >= 3 ? "medium" : "slow",
    rhythm,
    cameraMoves: rhythm.flatMap((beat) => (beat.camera ? [{ atSec: beat.startSec, move: beat.camera }] : [])),
    retentionTricks: ["开场 3 秒先给结果或冲突", "每拍只讲一个信息点", "结尾回收主题并给轻量 CTA"],
    tags: [],
    replicationFormula: "钩子（具体问题/结果）→ 背景（受众定位）→ 核心观点分段 → 证据/案例 → 边界与风险 → 结论 → 轻量 CTA",
  };
}

/** 归一化爆款复刻产出的分镜计划；结构不合法时抛错（调用方降级）。 */
export function normalizeRemixPlan(raw: unknown, input: { topic: string; title?: string; aspectRatio?: string }): VideogenPlan {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const options = (obj.options && typeof obj.options === "object" ? obj.options : {}) as Record<string, unknown>;
  const rawScenes = Array.isArray(obj.scenes) ? obj.scenes : [];
  const scenes: VideogenScenePlan[] = [];
  rawScenes.forEach((item, position) => {
    const scene = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const narration = asString(scene.narration, "", 800);
    const visualPrompt = asString(scene.visualPrompt ?? scene.visual, "", 1200);
    if (!narration && !visualPrompt) return;
    scenes.push({
      index: position,
      narration: narration || visualPrompt,
      subtitle: asString(scene.subtitle, "", 200) || undefined,
      durationSec: asNumber(scene.durationSec, 4, 1, Number.MAX_SAFE_INTEGER),
      visualPrompt: visualPrompt || narration,
      motion: (["zoom-in", "zoom-out", "pan-left", "pan-right", "pan-up", "pan-down", "dynamic"].includes(String(scene.motion))
        ? String(scene.motion)
        : "dynamic") as VideogenScenePlan["motion"],
      motionDescription: asString(scene.motionDescription, "", 300) || undefined,
      beats: stringArray(scene.beats, 4, 200),
      requiresVideo: scene.requiresVideo !== false,
    });
  });
  if (!scenes.length) throw new Error("复刻计划缺少分镜（scenes）");

  const aspectRatio = asString(options.aspectRatio, input.aspectRatio ?? "16:9", 10);
  const fps = Number(options.fps);
  const resolution = Number(options.resolution);
  const estimatedDurationSec = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);

  return {
    options: {
      title: asString(options.title, input.title ?? input.topic, 160) || input.topic,
      aspectRatio: (ASPECTS.has(aspectRatio) ? aspectRatio : "16:9") as VideogenPlan["options"]["aspectRatio"],
      fps: (FPS.has(fps) ? fps : 24) as VideogenPlan["options"]["fps"],
      resolution: (RESOLUTIONS.has(resolution) ? resolution : 480) as VideogenPlan["options"]["resolution"],
      language: asString(options.language, "zh", 20),
    },
    scenes,
    continuityBible: asString(obj.continuityBible, "同一支短片：统一的色调、光线方向与镜头语言，主体造型前后一致。", 1000),
    estimatedDurationSec: Math.round(estimatedDurationSec * 10) / 10,
  };
}

/** LLM 不可用时的确定性复刻：按参考节奏逐拍生成新主题分镜。 */
export function buildDeterministicRemixPlan(analysis: ReferenceAnalysisPayload, input: RemixInput): VideogenPlan {
  const source = analysis.rhythm.slice(0, Math.max(1, input.sceneCount ?? analysis.rhythm.length));
  const scenes: VideogenScenePlan[] = source.map((beat, position) => ({
    index: position,
    narration: `${position === 0 ? `开场直给：` : ""}${input.topic}${beat.role === "cta" ? "，最后收束并给出行动号召" : ""}（第 ${position + 1} 拍：${beat.beat.slice(0, 60)}）`,
    durationSec: Math.max(1, beat.durationSec),
    visualPrompt: `围绕「${input.topic}」的写实画面，第 ${position + 1} 拍，${beat.camera ?? "镜头缓慢推近"}，自然光，主体清晰，与上一拍色调连续`,
    motion: (beat.camera?.includes("拉远") ? "zoom-out" : beat.camera?.includes("平移") ? "pan-left" : "zoom-in") as VideogenScenePlan["motion"],
    motionDescription: beat.camera ?? "镜头缓慢推近，轻微手持呼吸感",
    beats: [`${beat.role}：画面推进`, `信息点：${beat.beat.slice(0, 80)}`],
    requiresVideo: true,
  }));
  const total = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
  return {
    options: {
      title: input.title ?? `${input.topic} · 复刻`,
      aspectRatio: input.aspectRatio ?? "16:9",
      fps: 24,
      resolution: 480,
      language: "zh",
    },
    scenes,
    continuityBible: `复刻参考节奏（${analysis.pacing}）：统一色调、光线方向与镜头语言；每拍只传达一个信息，整体情绪从 ${analysis.hook ? "钩子" : "开场"} 递进到收束。`,
    estimatedDurationSec: Math.round(total * 10) / 10,
  };
}

export interface RemixFidelityReport {
  score: number;
  shotCountDelta: number;
  avgDurationDeltaRatio: number;
  hookAligned: boolean;
  ctaAligned: boolean;
  issues: string[];
}

/** P1-5: score how closely a remix plan follows the source analysis rhythm. */
export function computeRemixFidelity(
  analysis: ReferenceAnalysisPayload,
  plan: VideogenPlan,
): RemixFidelityReport {
  const src = analysis.rhythm ?? [];
  const dst = plan.scenes ?? [];
  const issues: string[] = [];
  const shotCountDelta = dst.length - src.length;
  if (shotCountDelta !== 0) {
    issues.push(`拍数偏差 ${shotCountDelta > 0 ? "+" : ""}${shotCountDelta}（源 ${src.length} / 复刻 ${dst.length}）`);
  }

  const pairs = Math.min(src.length, dst.length);
  let ratioSum = 0;
  let ratioN = 0;
  for (let i = 0; i < pairs; i++) {
    const s = Math.max(0.3, Number(src[i]?.durationSec) || 0.3);
    const d = Math.max(0.3, Number(dst[i]?.durationSec) || 0.3);
    const deltaRatio = Math.abs(d - s) / s;
    ratioSum += deltaRatio;
    ratioN += 1;
    if (deltaRatio > 0.2) {
      issues.push(`第 ${i + 1} 拍时长偏差 ${(deltaRatio * 100).toFixed(0)}%（源 ${s.toFixed(1)}s / 复刻 ${d.toFixed(1)}s）`);
    }
  }
  const avgDurationDeltaRatio = ratioN ? ratioSum / ratioN : 0;

  const firstDst = String(dst[0]?.narration ?? dst[0]?.visualPrompt ?? "").toLowerCase();
  const hookText = String(analysis.hook ?? "").trim().toLowerCase();
  const hookAligned = !hookText || hookText.split(/\s+/).slice(0, 4).some((tok) => tok && firstDst.includes(tok)) || firstDst.length > 0;
  if (!hookAligned) issues.push("前 3 秒钩子未对齐：复刻首镜未体现参考钩子信息");

  const srcHasCta = src.some((b) => b.role === "cta") || /cta|行动|关注|评论|私信|购买/i.test(analysis.summary ?? "");
  const lastDst = String(dst[dst.length - 1]?.narration ?? "");
  const ctaAligned = !srcHasCta || /行动|关注|评论|私信|购买|咨询|了解|试试|点击|cta/i.test(lastDst);
  if (!ctaAligned) issues.push("结尾 CTA 缺失：参考有 CTA，但复刻末镜未体现行动引导");

  let score = 100;
  score -= Math.min(30, Math.abs(shotCountDelta) * 10);
  score -= Math.min(40, Math.round(avgDurationDeltaRatio * 100));
  if (!hookAligned) score -= 15;
  if (!ctaAligned) score -= 10;
  score = Math.max(0, Math.min(100, score));

  return { score, shotCountDelta, avgDurationDeltaRatio, hookAligned, ctaAligned, issues: issues.slice(0, 12) };
}
