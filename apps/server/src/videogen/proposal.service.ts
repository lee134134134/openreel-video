import { Injectable, Logger } from "@nestjs/common";
import type { GenerateVideogenPlanArgs, SkillInput, VideogenAspectRatio, VideogenCharacter, VideogenPlan, VideogenScenePlan } from "@openreel/plugin-sdk";
const ALLOWED_EMOTIONS = ["neutral", "calm", "gentle", "serious", "friendly"] as const;
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { resolveWorkflowSkillPrompt } from "../llm/workflow-skills";
import { PromptDirectorService } from "./prompt-director.service";
import { PlanAuditService } from "./plan-audit.service";
import { applyKeyImages, type KeyImageMode } from "./key-images";

export interface ProposePlanInput {
  brief: string;
  sceneCount?: number;
  aspectRatio?: VideogenAspectRatio;
  styleHint?: string;
  language?: string;
  /** Target narration length in characters (long-form explainer scripts). */
  narrationChars?: number;
  /** Share of the total runtime occupied by speech, e.g. 0.88. */
  speechRatio?: number;
  /** Narration style profile label, e.g. "通用解说/图文 · 自然节奏". */
  narrationProfile?: string;
  /** Creative skills to load for this plan. Defaults to the director skill. */
  skills?: SkillInput[];
  /** User key images (absolute paths or /api/files URLs) attached to scenes. */
  keyImages?: string[];
  keyImageMode?: KeyImageMode;
}

const RATIOS: VideogenAspectRatio[] = ["16:9", "9:16", "1:1", "4:5"];
const MOTIONS = ["zoom-in", "zoom-out", "pan-left", "pan-right", "pan-up", "pan-down", "dynamic", "static"] as const;
const PLAN_MAX_TOKENS = Math.max(
  4_000,
  Number(process.env.VIDEOGEN_PLAN_MAX_TOKENS) || 12_000,
);

/**
 * Cinematic picture requirements. The product only ships one look: a
 * photoreal live-action film. Every scene must be a real, filmable shot with
 * motivated lighting and camera movement — never a presentation slide.
 */
const CINEMATIC_VISUAL_REQUIREMENTS = `【画面硬要求 · 电影级写实 / 24fps 连贯动态】
这是一部真人实拍质感的电影短片，不是演示文稿、不是 PPT、不是卡通或插画：
- visualPrompt 必须是"摄影机拍到的真实场景"：写清地点、时间、天气、人物、服装、动作、道具、光源方向、景别与镜头焦段；所有细节必须符合物理真实。
- 画面风格固定为电影摄影：自然光或动机明确的实用光，浅景深，真实皮肤纹理与毛孔，35mm 胶片颗粒，轻微光晕，冷暗部与温暖高光的电影调色；构图按成片画幅使用电影宽银幕语言，主体不要贴边。
- 每个镜头都必须有摄影机运动：motion 从 zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / dynamic 中选择，motionDescription 用一句电影语言写清运镜（例如"镜头缓慢推近人物面部，呼吸感轻微手持"）。
- requiresVideo 必须为 true；禁止静止图片式画面。输出按 24fps 设计，通过关键帧生成连贯帧序列，让动作与运镜连贯不呆板。
- 禁止：文字、字幕、标题、logo、水印、图表、几何图示、卡片、UI、边框、浅色留白版式；禁止卡通、动漫、插画、3D 渲染、CGI 感、游戏画面、海报、信息图、PPT 模板。
- 禁止把内容写成"要点列表"；信息只能由画面、人物动作与旁白承载。`;

/**
 * One continuous film world across every shot.
 */
const CINEMATIC_SYSTEM_REQUIREMENTS = `【电影连续性 · 同一部片子的镜头语言】
- 先写 continuityBible，把它当作"影片摄影圣经"（一段话，不超过 160 字）：年代与地点、时间与天气、主色调与色温、灯光方向、镜头焦段与景深、胶片质感、人物造型与关键道具。所有镜头必须严格复用。
- 镜头之间用电影语法衔接：景别递进（远景交代环境 → 中景人物关系 → 近景情绪）、动作匹配、视线匹配；不要无动机跳切，不要每镜头换风格。
- 每个场景的 beats 写 2 到 4 条"镜头内的画面动作"，按时间顺序，不是信息出现顺序，也不是转场效果。
- 全片保持同一套调色、同一批人物与场景；除非旁白明确要求，不出现文字、字幕、界面或演示元素。`;

/** Spoken-style requirements: colloquial, relaxed, natural, everyday conversation feel, plain (not exaggerated). */
const NARRATION_STYLE_GUIDE = `旁白 narration 要口语化、松弛自然、带轻微日常对话感，语气平实不夸张（像跟朋友聊天一样讲清楚）：
- 短句为主，每句尽量不超过 18 个字；长句必须拆短，用逗号/句号制造自然停顿和呼吸感；
- 用日常说法，不用书面腔、官话、套话；可以有轻微口语连接词，但不要油腻网络梗；
- 情绪强度控制在 0.5–0.6（克制、平实）；不要喊口号、不要煽情、不要夸张表演；
- 禁止“你知道吗/更妙的是/绝绝子”等网感口头禅；禁止排比长句、生硬总结、镜头术语、Markdown、引号和括号注释；
- 每句以中文标点（。！？，）结尾；subtitle 与 narration 同步、可稍精简；
- ttsVoiceId 默认留空（系统使用 indexTTS2 本地配音）；如需指定仅可用 "default"；
- emotion 统一使用 neutral/calm（平实自然）；styleDegree 固定 0.5–0.6。
`;

export { extractPlanJson } from "./plan-json";
import { extractPlanJson } from "./plan-json";
import { completeStructuredJson } from "../llm/structured-output";

function jsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\n/g, " ").replace(/\\"/g, '"').trim();
  }
}

/**
 * Some gateways return almost-valid JSON with a stray character that breaks
 * JSON.parse. Recover the individual scene objects so the model's actual
 * narration and documentary-style visual descriptions are still used instead
 * of silently falling back to the generic placeholder plan.
 */
function salvagePlan(content: string, request: ProposePlanInput): unknown {
  const blocks = content.match(/\{[^{}]*"narration"[^{}]*\}/g);
  if (!blocks?.length) return null;
  const field = (block: string, name: string): string => {
    const match = block.match(new RegExp(`"${name}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
    return match ? jsonString(match[1]) : "";
  };
  const number = (block: string, name: string): number => {
    const match = block.match(new RegExp(`"${name}"\\s*:\\s*([0-9.]+)`));
    return match ? Number(match[1]) : 0;
  };
  const scenes = blocks.map((block, index) => {
    const narration = field(block, "narration");
    const visualPrompt = field(block, "visualPrompt");
    const motion = field(block, "motion");
    const emotion = field(block, "emotion");
    const motionDescription = field(block, "motionDescription");
    const beatsMatch = block.match(/"beats"\s*:\s*\[([\s\S]*?)\]/);
    const beats = beatsMatch
      ? [...beatsMatch[1].matchAll(/"((?:\\.|[^"\\])*)"/g)]
          .map((match) => jsonString(match[1]).trim())
          .filter(Boolean)
      : [];
    return {
      index,
      narration,
      subtitle: field(block, "subtitle") || narration,
      durationSec: number(block, "durationSec") || 6,
      visualPrompt,
      motion: MOTIONS.includes(motion.toLowerCase() as (typeof MOTIONS)[number])
        ? motion.toLowerCase() as (typeof MOTIONS)[number]
        : "dynamic",
      motionDescription: motionDescription || undefined,
      beats: beats.length > 1 ? beats : undefined,
      requiresVideo: true,
      emotion: emotion || undefined,
    };
  });
  if (!scenes.some((scene) => scene.narration || scene.visualPrompt)) return null;
  const titleMatch = content.match(/"title"\s*:\s*"((?:\\.|[^"\\])*)"/);
  const continuityMatch = content.match(/"continuityBible"\s*:\s*"((?:\\.|[^"\\])*)"/);
  return {
    options: {
      title: titleMatch ? jsonString(titleMatch[1]) : request.brief,
      aspectRatio: request.aspectRatio,
      language: request.language,
    },
    continuityBible: continuityMatch ? jsonString(continuityMatch[1]) : undefined,
    scenes,
    estimatedDurationSec: scenes.reduce((sum, scene) => sum + scene.durationSec, 0),
  };
}

function parsePlanResponse(content: string, request: ProposePlanInput): unknown {
  try {
    return extractPlanJson(content);
  } catch (error) {
    const salvaged = salvagePlan(content, request);
    if (!salvaged) throw error;
    return salvaged;
  }
}

export function validatePlan(value: unknown, request: ProposePlanInput): VideogenPlan {
  if (!value || typeof value !== "object") throw new Error("视频计划必须是对象");
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.scenes) || !raw.scenes.length) throw new Error("视频计划缺少 scenes");
  const rawOptions = (raw.options ?? {}) as Record<string, unknown>;
  const ratio = RATIOS.includes(rawOptions.aspectRatio as VideogenAspectRatio)
    ? rawOptions.aspectRatio as VideogenAspectRatio
    : request.aspectRatio ?? "16:9";
  const characters: VideogenCharacter[] = [];
  if (Array.isArray(raw.characters)) {
    for (const entry of raw.characters) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const name = String(item.name ?? "").trim().slice(0, 60);
      const appearance = String(item.appearance ?? "").trim().slice(0, 600);
      if (!name || !appearance) continue;
      const id = (String(item.id ?? `c${characters.length + 1}`).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || `c${characters.length + 1}`);
      if (characters.some((character) => character.id === id)) continue;
      characters.push({
        id,
        name,
        appearance,
        anchorPrompt: item.anchorPrompt ? String(item.anchorPrompt).trim().slice(0, 800) : undefined,
        seed: Number.isFinite(Number(item.seed)) ? Math.max(0, Math.floor(Number(item.seed))) : undefined,
      });
    }
  }
  const characterIds = new Set(characters.map((character) => character.id));
  const scenes: VideogenScenePlan[] = [];
  let total = 0;
  for (const [position, entry] of raw.scenes.entries()) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const narration = String(item.narration ?? "").trim() || request.brief;
    const rawDuration = Number(item.durationSec);
    // Duration follows the narration/action length. There is deliberately no
    // 60s per-shot cap and no 300s whole-film cut-off: those old limits
    // silently deleted later shots and truncated long stories.
    const durationSec = Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.max(2, rawDuration)
      : Math.max(2, Math.round((narration.length / 4.5) * 10) / 10);
    const emotionRaw = String(item.emotion ?? "").trim().toLowerCase();
    const rawBeats = Array.isArray(item.beats) ? item.beats : [];
    const beats = rawBeats
      .map((beat) => String(beat ?? "").trim())
      .filter(Boolean)
      .slice(0, 4);
    const sceneCharacters = Array.isArray(item.characters)
      ? item.characters.map((id) => String(id ?? "").trim()).filter((id) => characterIds.has(id))
      : [];
    const rawPack = (item.promptPack ?? {}) as Record<string, unknown>;
    const promptPack = rawPack && typeof rawPack === "object" && (rawPack.image || rawPack.video)
      ? {
          image: String(rawPack.image ?? "").trim().slice(0, 3_800),
          video: String(rawPack.video ?? "").trim().slice(0, 1_800),
          negative: String(rawPack.negative ?? "").trim().slice(0, 1_200),
          seed: Number.isFinite(Number(rawPack.seed)) ? Math.max(0, Math.floor(Number(rawPack.seed))) : undefined,
        }
      : undefined;
    scenes.push({
      index: position,
      narration,
      subtitle: item.subtitle ? String(item.subtitle) : narration,
      durationSec,
      visualPrompt: String(item.visualPrompt ?? "").trim() || `${request.styleHint ?? "professional cinematic"}, ${narration}`,
      motion: MOTIONS.includes(String(item.motion ?? "").toLowerCase() as (typeof MOTIONS)[number])
        ? String(item.motion).toLowerCase() as (typeof MOTIONS)[number]
        : "dynamic",
      motionDescription: item.motionDescription ? String(item.motionDescription).trim() : undefined,
      beats: beats.length > 1 ? beats : undefined,
      requiresVideo: item.requiresVideo === true,
      emotion: (ALLOWED_EMOTIONS as readonly string[]).includes(emotionRaw)
        ? emotionRaw
        : "neutral",
      characters: sceneCharacters.length ? sceneCharacters : undefined,
      promptPack,
    });
    total += durationSec;
  }
  if (!scenes.length) throw new Error("视频计划没有有效场景");
  const fps = [24, 30, 60].includes(Number(rawOptions.fps)) ? Number(rawOptions.fps) as 24 | 30 | 60 : 24;
  const resolution = [480, 720, 1080, 2160].includes(Number(rawOptions.resolution))
    ? Number(rawOptions.resolution) as 480 | 720 | 1080 | 2160
    : 480;
  return {
    options: {
      title: String(rawOptions.title ?? request.brief).slice(0, 120) || "未命名视频",
      aspectRatio: ratio,
      fps,
      resolution,
      language: String(rawOptions.language ?? request.language ?? "zh-CN"),
      ttsVoiceId: rawOptions.ttsVoiceId ? String(rawOptions.ttsVoiceId) : undefined,
      accentColorHex: rawOptions.accentColorHex ? String(rawOptions.accentColorHex) : "#0071E3",
      bgmRef: rawOptions.bgmRef ? String(rawOptions.bgmRef) : undefined,
      bgmVolume: Number.isFinite(Number(rawOptions.bgmVolume)) ? Math.max(0, Math.min(1, Number(rawOptions.bgmVolume))) : undefined,
    },
    continuityBible: String(raw.continuityBible ?? "").trim().slice(0, 600) || undefined,
    characters: characters.length ? characters : undefined,
    scenes,
    estimatedDurationSec: Number(total.toFixed(3)),
  };
}

const FALLBACK_SHOTS = [
  {
    motion: "zoom-in",
    motionDescription: "远景缓慢推近，交代真实环境与光线。",
    beats: ["远景交代环境、天气与时间。", "镜头缓慢推进，主体进入画面。"],
    frame: "远景建立镜头",
  },
  {
    motion: "pan-right",
    motionDescription: "镜头从侧面横向平移，跟随主体的真实动作。",
    beats: ["中景跟随主体动作。", "镜头平移带出周边真实环境。"],
    frame: "中景跟拍镜头",
  },
  {
    motion: "pan-up",
    motionDescription: "镜头从细节缓慢上摇到人物与空间。",
    beats: ["近景聚焦手部与道具细节。", "镜头上摇，露出人物与空间关系。"],
    frame: "近景细节镜头",
  },
  {
    motion: "zoom-out",
    motionDescription: "特写缓慢拉远，呼吸感轻微手持。",
    beats: ["特写捕捉皮肤与材质纹理。", "镜头拉远，环境逐渐完整。"],
    frame: "特写情绪镜头",
  },
  {
    motion: "dynamic",
    motionDescription: "手持跟随主体穿过场景，轻微晃动。",
    beats: ["主体在真实空间中行动。", "镜头跟随，背景产生自然视差。"],
    frame: "跟随运动镜头",
  },
  {
    motion: "pan-left",
    motionDescription: "镜头缓慢左摇，收束在环境与光线里。",
    beats: ["景别递进到环境全貌。", "镜头左摇，落在收束构图上。"],
    frame: "远景收束镜头",
  },
] as const;

function cleanSubject(brief: string): string {
  return brief
    .replace(/^(请|帮我|麻烦|我要|我想|想要|需要)?\s*(生成|制作|做|拍|创作|产出)?\s*(一个|一段|条)?\s*/i, "")
    .replace(/\b\d+\s*(秒|s|sec|seconds?)\b/gi, "")
    .replace(/(的视频|短视频|视频|片子|镜头|画面)$/g, "")
    .replace(/[。！？!?\s]+$/g, "")
    .trim() || brief.replace(/[。！？!?\s]+$/g, "").trim();
}

function isVisualInstruction(brief: string): boolean {
  const b = brief.trim();
  if (b.length > 120) return false;
  // Explicit generation instruction, or a short "<subject>视频/片子" request with duration.
  return /(生成|制作|做一个|做一段|拍一个|拍一段|来一个|来一段|帮我做|帮我拍|帮我生成)/.test(b)
    || (/\d+\s*(秒|s|sec|seconds?)\b/i.test(b) && /(视频|短片|片子|镜头|画面)/.test(b));
}

export function fallbackPlan(request: ProposePlanInput): VideogenPlan {
  const brief = request.brief.trim() || "未命名短视频";
  const clean = brief.replace(/[。！？!?\s]+$/g, "");
  const instruction = isVisualInstruction(clean);
  const subject = instruction ? cleanSubject(clean) : clean;
  const sentences = brief
    .split(/[。！？!?\n]+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const requestedSeconds = Number(brief.match(/(\d+)\s*(?:秒|s\b|seconds?)/i)?.[1] ?? 0);
  // The deterministic fallback follows the source too: no 120s / 12-shot cap.
  const totalSec = requestedSeconds > 0 ? requestedSeconds : Math.max(4, brief.length * 0.12);
  // 兜底分镜以文字句子为单位，避免同一句旁白在多个镜头里被重复配音。
  const explicitCount = Number(request.sceneCount);
  const requestedCount = Number.isFinite(explicitCount) && explicitCount > 0
    ? Math.round(explicitCount)
    : Math.max(1, Math.round(totalSec / 5));
  const count = Math.max(1, Math.min(requestedCount, Math.max(1, sentences.length)));
  const durationSec = Math.max(2, totalSec / count);
  const scenes: VideogenScenePlan[] = Array.from({ length: count }, (_, index) => {
    const shot = FALLBACK_SHOTS[index % FALLBACK_SHOTS.length];
    const sourceSentence = sentences[index % Math.max(1, sentences.length)] || clean;
    // For a short visual instruction ("生成一个5s橘猫生气的视频"), don't read the
    // instruction aloud as narration; use a short subject caption so TTS sounds natural.
    const narration = instruction ? (count === 1 ? subject : (sentences[index] || subject)) : sourceSentence;
    const visualCore = instruction
      ? `电影级实拍特写/中景：${subject}。主体清晰可见，占据画面主体，动作自然真实。`
      : `电影级实拍画面：${subject}。${shot.frame}，真实地点与自然光，35mm 镜头，浅景深，人物/主体细节真实，轻微胶片颗粒，冷暗部与温暖高光的电影调色，无任何文字或图示。`;
    const motionDescription = instruction
      ? "镜头缓慢推近主体，轻微手持呼吸感，跟随主体动作，保持主体始终在画面中央。"
      : shot.motionDescription;
    return {
      index,
      narration,
      subtitle: narration,
      durationSec,
      visualPrompt: visualCore,
      motion: instruction ? "dynamic" : shot.motion,
      motionDescription,
      beats: instruction
        ? [`主体${subject}的关键动作清晰发生。`, "镜头稳定跟随，细节与情绪自然呈现。"]
        : [...shot.beats],
      requiresVideo: true,
    };
  });
  return {
    options: {
      title: (instruction ? subject : clean).slice(0, 120),
      aspectRatio: request.aspectRatio ?? "16:9",
      fps: 24,
      resolution: 480,
      language: request.language ?? "zh-CN",
      // Leave ttsVoiceId unset so runtime selects the best configured voice (or mock as last resort)
      // instead of forcing mock in every offline fallback plan.
      ttsVoiceId: undefined,
      accentColorHex: "#0071E3",
    },
    scenes,
    continuityBible: `同一部写实电影：自然光源与动机光，35mm 镜头浅景深，真实皮肤与材质质感，低饱和电影调色，冷暗部与温暖高光，轻微 35mm 胶片颗粒；全片主体造型、地点与色调保持一致。`,
    estimatedDurationSec: durationSec * scenes.length,
  };
}

@Injectable()
export class ProposalService {
  private readonly logger = new Logger(ProposalService.name);

  constructor(
    private readonly client: OpencodeClient,
    /** Optional so unit tests can exercise the raw planner without a second LLM pass. */
    private readonly director?: PromptDirectorService,
    private readonly planAudit?: PlanAuditService,
  ) {}

  async proposePlan(input: ProposePlanInput | GenerateVideogenPlanArgs): Promise<VideogenPlan> {
    const request: ProposePlanInput = { ...input, brief: String(input.brief ?? "").trim() };
    if (!request.brief) throw new Error("brief 不能为空");
    const withKeyImages = (plan: VideogenPlan): VideogenPlan =>
      applyKeyImages(plan, request.keyImages, request.keyImageMode);
    const finalize = async (plan: VideogenPlan): Promise<VideogenPlan> => {
      const out = withKeyImages(await this.direct(plan, request.skills));
      if (!this.planAudit) return out;
      try {
        const audit = await this.planAudit.audit(out, { semantic: false });
        return Object.assign(out, { audit });
      } catch (err) {
        this.logger.warn(`计划 Pre-flight 审核失败（已跳过）: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
        return out;
      }
    };
    if (!hasOpencodeCredentials(this.client)) return finalize(fallbackPlan(request));
    try {
      const structured = await completeStructuredJson(this.client, {
        // Empty model lets the client use the auto-discovered free model of
        // whichever account is currently active.
        model: "",
        maxTokens: PLAN_MAX_TOKENS,
        // Structured JSON: skip hidden reasoning so the whole budget goes to
        // the plan instead of a truncated reasoning trace.
        reasoningEffort: "low",
        messages: [
          {
            role: "system",
            content: NARRATION_STYLE_GUIDE + "\n\n" + CINEMATIC_VISUAL_REQUIREMENTS + "\n\n" + CINEMATIC_SYSTEM_REQUIREMENTS + "\n\n" + resolveWorkflowSkillPrompt({
              workflow: "video-script",
              skills: request.skills,
              text: `${request.brief}\n${request.styleHint ?? ""}`,
            }) + "\n\n你是电影导演兼摄影指导。只输出严格 JSON，不要 Markdown。结构为 {options:{title,aspectRatio,fps,resolution,language,ttsVoiceId},continuityBible:「影片摄影圣经」,characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats:[「镜头内画面动作1」,「镜头内画面动作2」],requiresVideo,emotion,characters:[角色id]}],estimatedDurationSec}。先识别全片反复出现的主体（人物/动物/物体），为每个主体写固定外观描述，后续镜头必须逐字复用；没有明确主体时 characters 输出空数组。motion 必须是 zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / dynamic 之一，禁止 static；motionDescription 写一句具体运镜。beats 写镜头内按时间发生的画面动作，2 到 4 条。visualPrompt 必须是可实拍的真实场景描述（地点、主体、外观、动作、光线、景别、焦段），禁止任何文字、图示、幻灯片与卡通元素。fps 默认 24，只能是24/30/60；resolution 默认 480（审片档，可选 480/720/1080/2160）；aspectRatio只能16:9/9:16/1:1/4:5，默认 16:9。镜头数量由台词和关键分镜的需要决定，若请求里给了 sceneCount 仅作参考目标，不是上限；场景时长按台词长度与动作需要决定（至少 2 秒），不设固定上限。如果用户只给一句简短画面描述（不是文章），就按该描述直接拍 1-3 个镜头，不要擅自扩写成长故事；narration 写一句自然可读的短旁白（不要复述“生成一个视频/做一个视频”这类指令），如果画面本身已足够表达也可以用极短的氛围旁白；visualPrompt 要把主体、动作、情绪、环境写具体，让图像模型能直接画出画面。",
          },
          {
            role: "user",
            content: JSON.stringify({
              ...request,
              // A caller-provided count is a soft target only. The model
              // decides the real shot count from the narration and storyboard.
              ...(Number(request.sceneCount) > 0
                ? { sceneCount: Math.round(Number(request.sceneCount)) }
                : {}),
            }),
          },
        ],
        label: "视频计划",
        extract: (content) => parsePlanResponse(content, request),
        validate: (raw) => validatePlan(raw, request),
        fallback: () => fallbackPlan(request),
        onRepair: (error, attempt) =>
          this.logger.warn(`视频计划 JSON 不合法（第 ${attempt} 次修复）: ${error.slice(0, 200)}`),
      });
      return finalize(structured.value);
    } catch (err) {
      this.logger.warn(`LLM plan failed, using deterministic fallback: ${String((err as Error)?.message ?? err)}`);
      return finalize(fallbackPlan(request));
    }
  }

  /** Run the second prompt-engineering pass when wired in production. */
  private async direct(plan: VideogenPlan, skills?: SkillInput[]): Promise<VideogenPlan> {
    if (!this.director) return plan;
    try {
      return await this.director.direct(plan, { skills });
    } catch (err) {
      this.logger.warn(`提示词导演失败，保留原计划: ${String((err as Error)?.message ?? err)}`);
      return plan;
    }
  }

  /** Revise an existing plan according to user feedback, keeping whatever
   * the user did not ask to change (title/voice/ratio unless touched). */
  async revisePlan(base: VideogenPlan, feedback: string, skills?: SkillInput[]): Promise<VideogenPlan> {
    const request: ProposePlanInput = {
      brief: `修订计划。修改要求：${feedback.trim() || "无具体要求，请优化节奏与画面描述"}`,
      aspectRatio: base.options?.aspectRatio,
      language: base.options?.language,
    };
    if (!hasOpencodeCredentials(this.client)) return base;
    try {
      const result = await this.client.complete({
        // Empty model lets the client use the auto-discovered free model of
        // whichever account is currently active.
        model: "",
        maxTokens: PLAN_MAX_TOKENS,
        // Structured JSON: skip hidden reasoning so the whole budget goes to
        // the plan instead of a truncated reasoning trace.
        reasoningEffort: "low",
        messages: [
          {
            role: "system",
            content: NARRATION_STYLE_GUIDE + "\n\n" + CINEMATIC_VISUAL_REQUIREMENTS + "\n\n" + CINEMATIC_SYSTEM_REQUIREMENTS + "\n\n" + resolveWorkflowSkillPrompt({
              workflow: "video-script",
              skills,
              text: `${feedback}\n${base.options?.title ?? ""}`,
            }) + "\n\n你是电影导演兼摄影指导。用户会给一个现有分镜计划和修改要求，输出修订后的完整计划，保持同一部片子的连续性。只输出严格 JSON，不要 Markdown。结构为 {options:{title,aspectRatio,fps,resolution,language,ttsVoiceId},continuityBible:「影片摄影圣经」,characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats:[「镜头内画面动作1」,「镜头内画面动作2」],requiresVideo,emotion,characters:[角色id]}],estimatedDurationSec}。保留原有人物的固定外观，新增人物必须补全外观；没有人物时 characters 输出空数组。motion 必须是 zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / dynamic 之一，禁止 static；beats 写镜头内按时间发生的画面动作，2 到 4 条。visualPrompt 必须是可实拍的真实场景描述，禁止文字、图示、幻灯片与卡通元素。fps 默认 24，只能是24/30/60；resolution 默认 480（审片档，可选 480/720/1080/2160）；aspectRatio只能16:9/9:16/1:1/4:5；未涉及修改的部分保持原样。",
          },
          { role: "user", content: JSON.stringify({ originalPlan: base, feedback: request.brief }) },
        ],
      });
      return this.direct(validatePlan(parsePlanResponse(result.content, request), request), skills);
    } catch (err) {
      this.logger.warn(`LLM plan revision failed, keeping base plan: ${String((err as Error)?.message ?? err)}`);
      return this.direct(base, skills);
    }
  }
}
