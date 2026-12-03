import { Injectable, Logger } from "@nestjs/common";
import type {
  AdaptArticleArgs,
  VideogenPlan,
  VideogenScript,
  VideogenScriptResult,
} from "@openreel/plugin-sdk";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { fallbackPlan, validatePlan, type ProposePlanInput } from "./proposal.service";
import { extractPlanJson } from "./plan-json";
import { PromptDirectorService } from "./prompt-director.service";
import { CINEMATIC_LAW } from "./prompting";

const MAX_ARTICLE_CHARS = 12_000;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

function sceneBudget(article: string, targetDurationSec?: number, requested?: number): number {
  if (Number.isFinite(Number(requested)) && Number(requested) > 0) {
    return clamp(Math.round(Number(requested)), 1, 12);
  }
  if (Number.isFinite(Number(targetDurationSec)) && Number(targetDurationSec) > 0) {
    return clamp(Math.round(Number(targetDurationSec) / 6), 3, 12);
  }
  // ~6s per shot, but never more shots than the article can support.
  const sentences = article.split(/[。！？!?\n]+/).filter((line) => line.trim().length > 6).length;
  return clamp(Math.min(10, Math.max(3, Math.round(article.length / 320))), 1, Math.max(1, Math.min(12, sentences)));
}

function firstSentence(text: string): string {
  const match = text.match(/^[\s\S]*?[。！？!?\n]/);
  return (match?.[0] ?? text).trim().slice(0, 160);
}

/**
 * Turns a pasted article into a short-film screenplay and shot list. The LLM
 * rewrites (never copies) the source, identifies recurring characters, and
 * budgets shots for the requested runtime; PromptDirectorService then locks
 * prompts and character anchors.
 */
@Injectable()
export class ScriptService {
  private readonly logger = new Logger(ScriptService.name);

  constructor(
    private readonly client: OpencodeClient,
    private readonly director: PromptDirectorService,
  ) {}

  async adaptArticle(input: AdaptArticleArgs): Promise<VideogenScriptResult> {
    const article = String(input.article ?? "").trim();
    if (!article) throw new Error("article 不能为空");
    const count = sceneBudget(article, input.targetDurationSec, input.sceneCount);
    const request: ProposePlanInput = {
      brief: article.slice(0, 2_000),
      sceneCount: count,
      aspectRatio: input.aspectRatio,
      styleHint: input.styleHint,
      language: input.language,
    };
    if (!hasOpencodeCredentials(this.client)) return this.fallback(article, request, input);
    try {
      const result = await this.client.complete({
        model: "",
        maxTokens: 7_000,
        reasoningEffort: "low",
        messages: [
          {
            role: "system",
            content: [
              "你是电影编剧兼导演。用户会给一篇文章，你要把它改写成一部可直接拍摄的写实短片剧本与分镜计划。",
              "改编原则：不照抄原文，不逐句复述；提炼核心事实与观点，重构成『钩子 → 展开 → 收束』的短片叙事；旁白是纪录片式短句（每句一般不超过 20 字），克制、具体、有信息量；不喊口号、不堆形容词、不写空泛总结。",
              "角色原则：识别全片反复出现的人物，为每人写固定外观（年龄、发型、脸型、服装、体态）与锚点肖像提示词；同一人物在所有镜头中的描述必须逐字一致。",
              "分镜原则：每个镜头必须是可实拍的写实电影画面（地点、时间、天气、人物、动作、道具、光源方向、景别、焦段）；镜头之间有景别递进、动作匹配或视线匹配；全片复用同一 continuityBible。",
              "禁止：幻灯片、PPT、卡片、信息图、图表、画面内文字、字幕、logo、水印、卡通、动漫、插画、3D 渲染。",
              CINEMATIC_LAW,
              `只输出严格 JSON，不要 Markdown：{title,logline,synopsis,options:{title,aspectRatio,fps,resolution,language,ttsVoiceId},continuityBible,characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo,emotion,characters}],estimatedDurationSec}。共 ${count} 个镜头；fps 只能是 24/30/60；resolution 只能是 720/1080/2160；aspectRatio 只能是 16:9/9:16/1:1/4:5。`,
            ].join("\n"),
          },
          {
            role: "user",
            content: JSON.stringify({
              title: input.title,
              targetDurationSec: input.targetDurationSec,
              sceneCount: count,
              aspectRatio: input.aspectRatio,
              styleHint: input.styleHint,
              language: input.language,
              article: article.slice(0, MAX_ARTICLE_CHARS),
            }),
          },
        ],
      });
      const payload = extractPlanJson(result.content) as Record<string, unknown>;
      const plan = validatePlan(payload, request);
      const script: VideogenScript = {
        title: String(payload.title ?? plan.options.title).trim().slice(0, 120) || plan.options.title,
        logline: String(payload.logline ?? "").trim().slice(0, 240),
        synopsis: String(payload.synopsis ?? "").trim().slice(0, 1_200),
        characters: plan.characters ?? [],
        scenes: plan.scenes,
      };
      const directed = await this.director.direct(plan);
      return { script: { ...script, characters: directed.characters ?? [] }, plan: directed };
    } catch (error) {
      this.logger.warn(
        `文章改编失败，使用离线分镜兜底: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
      );
      return this.fallback(article, request, input);
    }
  }

  private fallback(
    article: string,
    request: ProposePlanInput,
    input: AdaptArticleArgs,
  ): VideogenScriptResult {
    const sentences = article
      .split(/[。！？!?\n]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    const brief = sentences.slice(0, Math.max(4, request.sceneCount ?? 4)).join("。") || article.slice(0, 600);
    const plan = this.director.withDeterministicPacks(
      fallbackPlan({ ...request, brief, sceneCount: request.sceneCount }),
    );
    const script: VideogenScript = {
      title: String(input.title ?? "").trim() || firstSentence(article).replace(/[。！？!?\n]+$/g, "") || plan.options.title,
      logline: firstSentence(article),
      synopsis: article.slice(0, 300),
      characters: plan.characters ?? [],
      scenes: plan.scenes,
    };
    return { script, plan: this.withScriptTitle(plan, script.title) };
  }

  private withScriptTitle(plan: VideogenPlan, title: string): VideogenPlan {
    return { ...plan, options: { ...plan.options, title: title.slice(0, 120) || plan.options.title } };
  }
}
