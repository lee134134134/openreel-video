import { Injectable, Logger } from "@nestjs/common";
import type {
  AdaptArticleArgs,
  VideogenPlan,
  VideogenScript,
  VideogenScriptResult,
} from "@openreel/plugin-sdk";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { GenerationJobsService } from "../jobs/generation-jobs.service";
import { fallbackPlan, validatePlan, type ProposePlanInput } from "./proposal.service";
import { extractPlanJson } from "./plan-json";
import { completeStructuredJson } from "../llm/structured-output";
import { PromptDirectorService } from "./prompt-director.service";
import { CINEMATIC_LAW } from "./prompting";
import { applyKeyImages } from "./key-images";

const MAX_ARTICLE_CHARS = 12_000;
const SCRIPT_JOB_KIND = "videogen_script";

interface ScriptJobState {
  /** Validated shot plan; the LLM phase is skipped once this exists. */
  plan?: VideogenPlan;
  /** Plan after the prompt-director pass. */
  directed?: VideogenPlan;
  scriptTitle?: string;
  logline?: string;
  synopsis?: string;
  /** Final artifact, written once so a restart can return it immediately. */
  result?: VideogenScriptResult;
}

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
 *
 * Every phase is checkpointed in SQLite under one generation_jobs row:
 * script/plan -> directed prompts -> final artifact. A crash resumes at the
 * first missing phase instead of paying for the LLM call again.
 */
@Injectable()
export class ScriptService {
  private readonly logger = new Logger(ScriptService.name);

  constructor(
    private readonly client: OpencodeClient,
    private readonly director: PromptDirectorService,
    private readonly jobs: GenerationJobsService,
  ) {}

  async adaptArticle(input: AdaptArticleArgs): Promise<VideogenScriptResult> {
    const article = String(input.article ?? "").trim();
    if (!article) throw new Error("article 不能为空");
    const job = this.jobs.create(
      SCRIPT_JOB_KIND,
      { ...input, article: article.slice(0, MAX_ARTICLE_CHARS) },
      { stage: "生成剧本与分镜" },
    );
    return this.runScriptJob(job.id, input);
  }

  listJobs(): unknown {
    return this.jobs.list(SCRIPT_JOB_KIND);
  }

  getJob(id: string): unknown {
    return this.jobs.get(id) ?? null;
  }

  /** Manual retry for a failed script job (the LLM phase is skipped if the plan survived). */
  retry(jobId: string): unknown {
    const job = this.jobs.get<AdaptArticleArgs, ScriptJobState>(jobId);
    if (!job?.input?.article) return null;
    this.jobs.update(jobId, { status: "queued", stage: "重新执行", error: "" });
    void this.runScriptJob(jobId, job.input).catch((err) => {
      this.jobs.update(jobId, {
        status: "failed",
        stage: "失败",
        error: String((err as Error)?.message ?? err),
      });
    });
    return this.jobs.get(jobId);
  }

  /** Re-run screenplay jobs interrupted by a server restart. */
  resumeAfterRestart(): void {
    for (const job of this.jobs.listRecoverable<AdaptArticleArgs, ScriptJobState>(SCRIPT_JOB_KIND)) {
      if (!job.input?.article) {
        this.jobs.update(job.id, { status: "failed", error: "缺少原始文章，无法恢复" });
        continue;
      }
      this.jobs.update(job.id, { status: "queued", stage: "服务重启后继续执行", error: "" });
      void this.runScriptJob(job.id, job.input).catch((err) => {
        this.jobs.update(job.id, {
          status: "failed",
          stage: "失败",
          error: String((err as Error)?.message ?? err),
        });
      });
    }
  }

  private async runScriptJob(jobId: string, input: AdaptArticleArgs): Promise<VideogenScriptResult> {
    const article = String(input.article ?? "").trim();
    const count = sceneBudget(article, input.targetDurationSec, input.sceneCount);
    const request: ProposePlanInput = {
      brief: article.slice(0, 2_000),
      sceneCount: count,
      aspectRatio: input.aspectRatio,
      styleHint: input.styleHint,
      language: input.language,
    };
    const job = this.jobs.get<AdaptArticleArgs, ScriptJobState>(jobId);
    const state: ScriptJobState = job?.state ?? {};
    if (state.result) {
      this.jobs.update(jobId, { status: "done", stage: "完成", progress: 1, state, output: state.result });
      return state.result;
    }
    try {
      if (!state.plan) {
        this.jobs.update(jobId, { status: "running", stage: "生成剧本与分镜", progress: 0.05, state, error: "" });
        if (!hasOpencodeCredentials(this.client)) {
          const offline = this.fallback(article, request, input);
          this.jobs.update(jobId, {
            status: "done",
            stage: "离线分镜",
            progress: 1,
            state: { ...state, result: offline },
            output: offline,
          });
          return offline;
        }
        const structured = await completeStructuredJson(this.client, {
          maxTokens: 7_000,
          reasoningEffort: "low",
          messages: [
            {
              role: "system",
              content: [
                "你是短视频编剧兼导演。用户会给一篇文章，你要把它改写成可直接拍摄的口语化短片剧本与分镜计划。",
                "改编原则：不照抄原文，不逐句复述；提炼核心事实，重构成『钩子 → 展开 → 收束』的短视频叙事。旁白要口语化、松弛自然、带轻微日常对话感，语气平实不夸张；短句为主（每句尽量不超过 18 字），长句拆短；情绪强度 0.5–0.6。",
                "对应原则：每个镜头的 narration（台词）必须和 visualPrompt（画面动作）一一对应，观众听到的话能在画面里看到。",
                "角色原则：识别全片反复出现的人物，为每人写固定外观（年龄、发型、脸型、服装、体态）与锚点肖像提示词；同一人物在所有镜头中的描述必须逐字一致。",
                "分镜原则：每个镜头必须是可实拍的写实动态画面（地点、时间、天气、人物、动作、道具、光源方向、景别、焦段）；镜头之间有景别递进、动作匹配或视线匹配；全片复用同一 continuityBible。requiresVideo 必须为 true。",
                "24fps 原则：默认 fps=24；按 24 帧连贯运动设计，通过关键帧/帧序列生成连贯画面，禁止静止图片感、禁止呆板 PPT 感。",
                "禁止：幻灯片、PPT、卡片、信息图、图表、画面内文字、字幕、logo、水印、卡通、动漫、插画、3D 渲染、静止图展示。",
                CINEMATIC_LAW,
                `只输出严格 JSON，不要 Markdown：{title,logline,synopsis,options:{title,aspectRatio,fps,resolution,language,ttsVoiceId},continuityBible,characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo,emotion,characters}],estimatedDurationSec}。共 ${count} 个镜头；fps 默认 24（只能 24/30/60）；resolution 只能 720/1080/2160；aspectRatio 只能 16:9/9:16/1:1/4:5；emotion 用 neutral/calm；ttsVoiceId 留空。`,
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
          label: "剧本分镜",
          extract: (content) => extractPlanJson(content),
          validate: (raw) => validatePlan(raw as Record<string, unknown>, request),
          onRepair: (error, attempt) =>
            this.logger.warn(`剧本分镜 JSON 不合法（第 ${attempt} 次修复）: ${error.slice(0, 200)}`),
        });
        const payload = structured.raw as Record<string, unknown>;
        state.plan = structured.value;
        state.scriptTitle =
          String(payload.title ?? state.plan.options.title).trim().slice(0, 120) || state.plan.options.title;
        state.logline = String(payload.logline ?? "").trim().slice(0, 240);
        state.synopsis = String(payload.synopsis ?? "").trim().slice(0, 1_200);
        this.jobs.update(jobId, { stage: "剧本与分镜已生成", progress: 0.4, state });
      }

      const plan = state.plan;
      if (!plan) throw new Error("剧本计划为空");
      if (!state.directed) {
        state.directed = await this.director.direct(plan);
        this.jobs.update(jobId, { stage: "镜头提示词已锁定", progress: 0.7, state });
      }
      const withImages = applyKeyImages(state.directed, input.keyImages, input.keyImageMode);
      const script: VideogenScript = {
        title: state.scriptTitle || withImages.options.title,
        logline: state.logline ?? "",
        synopsis: state.synopsis ?? article.slice(0, 300),
        characters: withImages.characters ?? [],
        scenes: withImages.scenes,
      };
      const done: VideogenScriptResult = {
        script: { ...script, scenes: withImages.scenes },
        plan: withImages,
      };
      this.jobs.update(jobId, {
        status: "done",
        stage: "完成",
        progress: 1,
        state: { ...state, result: done },
        output: done,
      });
      return done;
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 500);
      this.jobs.update(jobId, { status: "failed", stage: "失败", error: message, state });
      this.logger.warn(`文章改编失败，使用离线分镜兜底: ${message.slice(0, 240)}`);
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
    const finalPlan = applyKeyImages(this.withScriptTitle(plan, script.title), input.keyImages, input.keyImageMode);
    return { script: { ...script, scenes: finalPlan.scenes }, plan: finalPlan };
  }

  private withScriptTitle(plan: VideogenPlan, title: string): VideogenPlan {
    return { ...plan, options: { ...plan.options, title: title.slice(0, 120) || plan.options.title } };
  }
}
