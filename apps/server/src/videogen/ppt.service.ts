import { Injectable, Logger } from "@nestjs/common";
import type {
  SkillInput,
  VideogenAspectRatio,
  VideogenPlan,
  VideogenPresenter,
  VideogenPresenterPosition,
  VideogenScenePlan,
} from "@openreel/plugin-sdk";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { resolveWorkflowSkillPrompt } from "../llm/workflow-skills";

export type PptLayout =
  | "cover"
  | "bullets"
  | "three_cards"
  | "split_left_right"
  | "hero_quote"
  | "closing";

export interface PptSlide {
  id: string;
  layout: PptLayout;
  title: string;
  bullets: string[];
  /** Spoken narration for this slide (also drives TTS + duration). */
  narration: string;
  /** Optional image prompt for the slide's visual (no on-screen text). */
  imagePrompt?: string;
  /** Estimated spoken duration in seconds. */
  durationSec: number;
}

export interface PptDeck {
  version: "1.0";
  title: string;
  theme: string;
  aspectRatio: VideogenAspectRatio;
  slides: PptSlide[];
}

export interface GeneratePptInput {
  markdown: string;
  title?: string;
  slideCount?: number;
  aspectRatio?: VideogenAspectRatio;
  voiceId?: string;
  language?: string;
  skills?: SkillInput[];
  /** Small corner presenter window (数字人小窗) rendered over the slides. */
  presenter?: VideogenPresenter;
}

export interface GeneratePptResult {
  deck: PptDeck;
  plan: VideogenPlan;
  /** Set when the LLM pass failed and the deterministic deck was used. */
  warning?: string;
}

const LAYOUTS = new Set<PptLayout>([
  "cover",
  "bullets",
  "three_cards",
  "split_left_right",
  "hero_quote",
  "closing",
]);
const ASPECTS = new Set<VideogenAspectRatio>(["16:9", "9:16", "1:1", "4:5"]);
const PRESENTER_POSITIONS = new Set<VideogenPresenterPosition>([
  "left-top",
  "right-top",
  "left-bottom",
  "right-bottom",
]);
const CHINESE_CHARS_PER_SEC = 4.2;

/** Validate the optional presenter overlay; unknown positions are dropped. */
export function normalizePresenter(raw: unknown): VideogenPresenter | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const position = asText(value.position, 20) as VideogenPresenterPosition;
  if (!PRESENTER_POSITIONS.has(position)) return undefined;
  const faceImage = asText(value.faceImage, 500) || undefined;
  const label = asText(value.label, 12) || undefined;
  return {
    position,
    ...(faceImage ? { faceImage } : {}),
    ...(label ? { label } : {}),
  };
}

const PPT_SKILL_PROMPT = `你是 AI FDE Hub 的 PPT 口播导演：把 Markdown 文档拆成「一屏一观点」的幻灯片，并为每页写口播。
- 每页只讲一个核心观点：标题短而具体（不超过 16 字），要点不超过 4 条、每条不超过 20 字。
- 第 1 页是封面（layout=cover），最后一页是结论/行动（layout=closing）；中间内容页按信息类型选 layout：bullets / three_cards / split_left_right / hero_quote。
- narration 是自然可信的口语讲解，保留原文事实、数字、限定条件与风险提示；不编造客户、数据、案例或个人经历。
- imagePrompt 只描述与内容相关的画面主体、场景、光线与风格，禁止画面文字、水印、真实品牌 Logo 与虚假界面。
- 不出现未经批准的价格、ROI、交付周期、SLA 或成功率承诺。`;

function asText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clampString(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(1, max - 1)).trim()}…`;
}

function estimateDurationSec(narration: string): number {
  const chars = narration.replace(/\s+/g, "").length;
  return Math.max(2, Math.min(30, Math.round((chars / CHINESE_CHARS_PER_SEC) * 10) / 10));
}

function deriveTitle(text: string, fallback: string): string {
  const heading = text.match(/^#{1,4}\s+(.+)$/m)?.[1]?.trim();
  if (heading) return clampString(heading, 16);
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (firstLine) return clampString(firstLine.replace(/^[#>*-\d.\s]+/, ""), 16);
  return fallback;
}

function bulletsFrom(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const listItems = lines
    .filter((line) => /^([-*•]|\d+[.)、])\s+/.test(line))
    .map((line) => line.replace(/^([-*•]|\d+[.)、])\s+/, "").trim())
    .filter(Boolean);
  const source = listItems.length ? listItems : sentencesFrom(lines.filter((line) => !/^#{1,4}\s+/.test(line)).join(" "));
  return source
    .map((item) => clampString(item.replace(/[*_`]/g, ""), 20))
    .filter(Boolean)
    .slice(0, 4);
}

function sentencesFrom(text: string): string[] {
  return text
    .replace(/[#>*`]/g, " ")
    .split(/(?<=[。！？!?；;])|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 2);
}

/** Deterministic fallback: split Markdown by headings (or paragraphs) into slides. */
export function buildDeterministicPptDeck(input: GeneratePptInput): PptDeck {
  const markdown = String(input.markdown ?? "").trim();
  const title = clampString(input.title || deriveTitle(markdown, "未命名演示"), 40) || "未命名演示";
  const requested = Number(input.slideCount);
  const target = Number.isFinite(requested) && requested > 0 ? Math.max(2, Math.min(30, Math.round(requested))) : 0;

  const headingMatches = [...markdown.matchAll(/^#{1,4}\s+(.+)$/gm)];
  interface Section {
    heading: string;
    body: string;
  }
  const sections: Section[] = [];
  if (headingMatches.length) {
    const intro = markdown.slice(0, headingMatches[0].index ?? 0).trim();
    if (intro) sections.push({ heading: title, body: intro });
    headingMatches.forEach((match, index) => {
      const start = (match.index ?? 0) + match[0].length;
      const end = headingMatches[index + 1]?.index ?? markdown.length;
      sections.push({ heading: match[1].trim(), body: markdown.slice(start, end).trim() });
    });
  } else {
    const paragraphs = markdown
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);
    paragraphs.forEach((paragraph, index) => {
      sections.push({ heading: deriveTitle(paragraph, `第 ${index + 1} 页`), body: paragraph });
    });
  }

  const selected = (target > 0 ? sections.slice(0, target) : sections).slice(0, 40);
  if (!selected.length) selected.push({ heading: title, body: markdown || title });

  const slides: PptSlide[] = selected.map((section, index) => {
    const bodyBullets = bulletsFrom(section.body);
    const sentences = sentencesFrom(section.body);
    const narration = (sentences.length ? sentences.slice(0, 4).join("") : section.body || section.heading).slice(0, 500);
    const layout: PptLayout =
      index === 0 ? "cover" : index === selected.length - 1 && selected.length > 2 ? "closing" : index % 4 === 2 ? "three_cards" : "bullets";
    const bullets = (bodyBullets.length ? bodyBullets : [clampString(section.heading, 20)]).slice(0, layout === "three_cards" ? 3 : 4);
    return {
      id: `s${String(index + 1).padStart(2, "0")}`,
      layout,
      title: clampString(section.heading, 20) || `第 ${index + 1} 页`,
      bullets,
      narration: narration || section.heading,
      imagePrompt: `与「${clampString(section.heading, 16)}」主题相关的写实场景或简洁抽象背景，留白构图，无文字与水印`,
      durationSec: estimateDurationSec(narration || section.heading),
    };
  });

  // Guarantee a closing slide when the document has enough substance.
  if (slides.length >= 2) {
    const last = slides[slides.length - 1];
    if (last.layout !== "closing") last.layout = "closing";
  }

  return {
    version: "1.0",
    title,
    theme: "midnight",
    aspectRatio: ASPECTS.has(input.aspectRatio ?? "16:9") ? (input.aspectRatio as VideogenAspectRatio) : "16:9",
    slides,
  };
}

function normalizeLlmDeck(raw: unknown, fallback: PptDeck): PptDeck {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawSlides = Array.isArray(obj.slides) ? obj.slides : [];
  const slides: PptSlide[] = [];
  rawSlides.slice(0, 40).forEach((item, index) => {
    const slide = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const title = clampString(asText(slide.title, 80), 20);
    const bullets = (Array.isArray(slide.bullets) ? slide.bullets : [])
      .map((bullet) => clampString(asText(bullet, 80), 20))
      .filter(Boolean)
      .slice(0, 4);
    const narration = asText(slide.narration ?? slide.notes, 500)
      || bullets.join("；")
      || title;
    if (!title && !narration) return;
    const layoutRaw = asText(slide.layout, 30) as PptLayout;
    const layout: PptLayout = LAYOUTS.has(layoutRaw)
      ? layoutRaw
      : index === 0
        ? "cover"
        : index === rawSlides.length - 1
          ? "closing"
          : "bullets";
    slides.push({
      id: `s${String(index + 1).padStart(2, "0")}`,
      layout,
      title: title || `第 ${index + 1} 页`,
      bullets: bullets.length ? bullets : [clampString(title || narration, 20)],
      narration,
      imagePrompt: asText(slide.imagePrompt ?? slide.image, 300) || undefined,
      durationSec: estimateDurationSec(narration),
    });
  });
  if (!slides.length) throw new Error("LLM deck 缺少 slides");
  return {
    version: "1.0",
    title: clampString(asText(obj.title, 80), 40) || fallback.title,
    theme: asText(obj.theme, 20) || fallback.theme,
    aspectRatio: fallback.aspectRatio,
    slides,
  };
}

function layoutToDiagram(layout: PptLayout): "cards" | "steps" | "metrics" | "outline" {
  if (layout === "three_cards" || layout === "split_left_right") return "cards";
  if (layout === "hero_quote") return "metrics";
  return "outline";
}

/** PPT deck → VideogenPlan: slides become narration scenes with slide metadata. */
export function buildPptPlan(deck: PptDeck, input: GeneratePptInput): VideogenPlan {
  const presenter = normalizePresenter(input.presenter);
  const scenes: VideogenScenePlan[] = deck.slides.map((slide, index) => ({
    index,
    narration: slide.narration,
    subtitle: slide.title,
    durationSec: slide.durationSec,
    shotRole: presenter ? "pip" : "broll",
    visualPrompt: slide.imagePrompt
      ? `Apple 风格演示幻灯片的背景画面（无文字）：${slide.imagePrompt}`
      : `Apple 风格演示幻灯片「${slide.title}」，要点：${slide.bullets.join("；")}`,
    motion: "zoom-in",
    motionDescription: "幻灯片平滑推近，要点依次高亮，保持文字清晰",
    beats: slide.bullets.slice(0, 4),
    requiresVideo: false,
    slide: {
      title: slide.title,
      bullets: slide.bullets,
      diagram: layoutToDiagram(slide.layout),
    },
  }));
  const estimatedDurationSec = Math.round(scenes.reduce((sum, scene) => sum + scene.durationSec, 0) * 10) / 10;
  return {
    options: {
      title: deck.title,
      aspectRatio: deck.aspectRatio,
      fps: 24,
      resolution: 480,
      language: input.language?.trim() || "zh",
      ttsVoiceId: input.voiceId,
      ...(presenter ? { presenter } : {}),
    },
    scenes,
    continuityBible:
      "同一套 AI FDE Hub 演示文稿：统一的深色主题、字体层级、留白版式与强调色；页面之间只推进内容，不切换视觉风格。",
    estimatedDurationSec,
  };
}

/** Markdown → PPT deck (FDE skills via LLM when available) → renderable VideogenPlan. */
@Injectable()
export class PptService {
  private readonly logger = new Logger(PptService.name);

  constructor(private readonly client: OpencodeClient) {}

  async generate(input: GeneratePptInput): Promise<GeneratePptResult> {
    const markdown = String(input.markdown ?? "").trim();
    if (!markdown) throw new Error("markdown 不能为空");
    const fallback = buildDeterministicPptDeck(input);

    if (!hasOpencodeCredentials(this.client)) {
      return this.finish(fallback, input);
    }

    try {
      const skillPrompt = resolveWorkflowSkillPrompt({
        workflow: "oral-presenter",
        skills: input.skills,
        text: markdown,
      }) || PPT_SKILL_PROMPT;
      const target = Math.max(2, Math.min(30, Number(input.slideCount) || 6));
      const result = await this.client.complete({
        model: "",
        maxTokens: 5000,
        reasoningEffort: "low",
        messages: [
          {
            role: "system",
            content:
              `${skillPrompt}\n\n${PPT_SKILL_PROMPT}\n\n` +
              "只输出严格 JSON：{title, slides:[{title, bullets:[string], layout:'cover'|'bullets'|'three_cards'|'split_left_right'|'hero_quote'|'closing', narration, imagePrompt}]}。不要 Markdown 代码块或解释。",
          },
          {
            role: "user",
            content: JSON.stringify({
              title: input.title,
              slideCount: target,
              aspectRatio: input.aspectRatio ?? "16:9",
              markdown: markdown.slice(0, 30_000),
            }),
          },
        ],
      });
      const deck = normalizeLlmDeck(extractJson(result.content), fallback);
      return this.finish(deck, input);
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 240);
      this.logger.warn(`PPT 生成 LLM 失败，使用确定性拆页: ${message}`);
      return { ...this.finish(fallback, input), warning: `LLM 拆页失败，已用本地规则拆分：${message}` };
    }
  }

  private finish(deck: PptDeck, input: GeneratePptInput): GeneratePptResult {
    return { deck, plan: buildPptPlan(deck, input) };
  }
}

function extractJson(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = fenced ?? content.match(/\{[\s\S]*\}/)?.[0];
  if (!candidate) throw new Error("LLM 响应中没有 JSON");
  return JSON.parse(candidate) as unknown;
}
