import { Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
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
import { resolveWorkflowSkillPrompt } from "../llm/workflow-skills";
import { applyKeyImages } from "./key-images";
import { PlanAuditService } from "./plan-audit.service";
import {
  DEFAULT_SCRIPT_SECTION_CHARS,
  MIN_SCRIPT_SPLIT_CHARS,
  mergeScriptSectionPlans,
  splitScriptSections,
  type ScriptSection,
} from "./script-sectioning";

const SCRIPT_JOB_KIND = "videogen_script";

/** Section size is a model-output concern, not a product cap on the film. */
const SCRIPT_SECTION_CHARS = Math.max(
  MIN_SCRIPT_SPLIT_CHARS,
  Number(process.env.VIDEOGEN_SCRIPT_SECTION_CHARS) || DEFAULT_SCRIPT_SECTION_CHARS,
);

/**
 * One section must be able to return a complete JSON scene list. The old
 * 7k-token budget was sized for the old 12-shot cap; long-form sections need
 * more room. Override with VIDEOGEN_SCRIPT_MAX_TOKENS on gateways with a
 * different output ceiling.
 */
const SCRIPT_SECTION_MAX_TOKENS = Math.max(
  4_000,
  Number(process.env.VIDEOGEN_SCRIPT_MAX_TOKENS) || 16_000,
);

interface ScriptSectionCheckpoint {
  index: number;
  plan: VideogenPlan;
  title?: string;
  logline?: string;
  synopsis?: string;
}

/** Default long-form video narration profile: explainer text style, natural pace, ~88% speech. */
export const DEFAULT_NARRATION_CHARS = 3_500;
export const DEFAULT_SPEECH_RATIO = 0.88;
export const DEFAULT_NARRATION_PROFILE = "通用解说/图文 · 自然节奏 · 说话占 88%";
/** Average Chinese speech rate used by validatePlan/estimate helpers (chars per second). */
const NARRATION_CHARS_PER_SEC = 4.5;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.max(min, num));
}

interface ScriptNarrationConfig {
  narrationChars: number;
  speechRatio: number;
  narrationProfile: string;
}

function resolveNarrationConfig(input: Pick<AdaptArticleArgs, "narrationChars" | "speechRatio" | "narrationProfile">): ScriptNarrationConfig {
  return {
    narrationChars: Math.round(clampNumber(input.narrationChars, 200, 30_000, DEFAULT_NARRATION_CHARS)),
    speechRatio: clampNumber(input.speechRatio, 0.4, 0.98, DEFAULT_SPEECH_RATIO),
    narrationProfile: String(input.narrationProfile ?? "").trim() || DEFAULT_NARRATION_PROFILE,
  };
}

interface ScriptJobState {
  /** Completed sections, in article order; the resume cursor. */
  sections?: ScriptSectionCheckpoint[];
  /** Number of sections at the time the job started (guards upgrades). */
  sectionCount?: number;
  /** Merged plan; the LLM sectioning phase is skipped once this exists. */
  plan?: VideogenPlan;
  /** Plan after the prompt-director pass. */
  directed?: VideogenPlan;
  scriptTitle?: string;
  logline?: string;
  synopsis?: string;
  /** Final artifact, written once so a restart can return it immediately. */
  result?: VideogenScriptResult;
}

function firstSentence(text: string): string {
  const match = text.match(/^[\s\S]*?[。！？!?\n]/);
  return (match?.[0] ?? text).trim().slice(0, 160);
}

/**
 * Turns a pasted article into a short-film screenplay and shot list. The LLM
 * rewrites (never copies) the source, identifies recurring characters, and
 * decides how many shots the narration and key storyboard actually need.
 *
 * There is no fixed shot count, runtime or source-length cap. A short article
 * is one LLM call; a long markdown article is split into ordered sections,
 * each checkpointed in SQLite, then merged. If one section is too large for a
 * model's output budget it is split further before falling back. A crash
 * resumes at the first missing section instead of paying for the whole article
 * again. PromptDirectorService then locks prompts and character anchors in
 * batches, so its own output budget does not become a shot cap either.
 */
/** How uploaded key images should influence the screenplay (person vs style vs exact frame). */
function keyImageDirective(mode?: AdaptArticleArgs["keyImageMode"]): string {
  if (mode === "character") {
    return "参考图用法（character）：用户上传的参考图是数字人/主角形象参考。所有镜头的主角必须保持与参考图一致的面部特征、发型、年龄感、服装与体态，并在 characters 中把该形象写成固定锚点；不要改成其他人。";
  }
  if (mode === "style") {
    return "参考图用法（style）：用户上传的参考图是画面风格与精致度参考。所有镜头的光线、色彩、景深、质感、构图与美术精致度向参考图看齐，但不要照抄参考图中的人物身份，按文章内容重新选角与布景。";
  }
  if (mode === "keyframe") {
    return "参考图用法（keyframe）：用户为各镜头提供了逐镜关键帧图。保持镜头顺序与画面主体和参考图一致，把后续动作写成自然衔接的连续动态镜头。";
  }
  return "";
}

@Injectable()
export class ScriptService {
  private readonly logger = new Logger(ScriptService.name);
  private readonly owner = `videogen-script-${randomUUID().slice(0, 8)}`;
  private readonly leaseMs = Math.max(30_000, Number(process.env.VIDEOGEN_SCRIPT_JOB_LEASE_MS ?? 120_000) || 120_000);
  private readonly heartbeats = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly client: OpencodeClient,
    private readonly director: PromptDirectorService,
    private readonly jobs: GenerationJobsService,
    @Optional() private readonly planAudit?: PlanAuditService,
  ) {}

  async adaptArticle(input: AdaptArticleArgs): Promise<VideogenScriptResult> {
    const article = String(input.article ?? "").trim();
    if (!article) throw new Error("article 不能为空");
    // Keep the full source in the durable job. Truncating here made the last
    // part of a long markdown document silently disappear from the film.
    const job = await this.jobs.create(
      SCRIPT_JOB_KIND,
      { ...input, article },
      { stage: "生成剧本与分镜" },
    );
    try {
      return await this.runScriptJob(job.id, input);
    } finally {
      this.stopHeartbeat(job.id);
    }
  }

  async listJobs(): Promise<unknown> {
    return await this.jobs.list(SCRIPT_JOB_KIND);
  }

  async getJob(id: string): Promise<unknown> {
    return await this.jobs.get(id) ?? null;
  }

  /** Manual retry for a failed script job (the LLM phase is skipped if the plan survived). */
  async retry(jobId: string): Promise<unknown> {
    const job = await this.jobs.get<AdaptArticleArgs, ScriptJobState>(jobId);
    if (!job?.input?.article) return null;
    await this.jobs.update(jobId, { status: "queued", stage: "重新执行", error: "" });
    void this.runScriptJob(jobId, job.input)
      .catch((err) => {
        void this.jobs.update(jobId, {
          status: "failed",
          stage: "失败",
          error: String((err as Error)?.message ?? err),
        });
      })
      .finally(() => this.stopHeartbeat(jobId));
    return await this.jobs.get(jobId);
  }

  private startHeartbeat(jobId: string): void {
    this.stopHeartbeat(jobId);
    this.heartbeats.set(jobId, setInterval(() => {
      void this.jobs.renewLease(jobId, this.owner, this.leaseMs).catch(() => undefined);
    }, Math.max(5_000, Math.floor(this.leaseMs / 3))));
  }

  private stopHeartbeat(jobId: string): void {
    const timer = this.heartbeats.get(jobId);
    if (timer) clearInterval(timer);
    this.heartbeats.delete(jobId);
  }

  private async claimJob(jobId: string): Promise<boolean> {
    const claimed = await this.jobs.claim(jobId, this.owner, this.leaseMs);
    if (!claimed) return false;
    this.startHeartbeat(jobId);
    return true;
  }

  private async patchJob(jobId: string, patch: Parameters<GenerationJobsService["update"]>[1]): Promise<void> {
    const owned = await this.jobs.updateClaimed(jobId, this.owner, patch);
    if (!owned) {
      const current = await this.jobs.get(jobId).catch(() => undefined);
      if (current?.status === "cancelled") throw new Error("cancelled");
    }
  }

  /** Re-run screenplay jobs interrupted by a server restart. */
  async resumeAfterRestart(): Promise<void> {
    try {
      const candidates = typeof (this.jobs as any).listClaimable === "function"
        ? await (this.jobs as any).listClaimable(SCRIPT_JOB_KIND)
        : await this.jobs.listRecoverable<AdaptArticleArgs, ScriptJobState>(SCRIPT_JOB_KIND);
      for (const job of candidates) {
        if (!job.input?.article) {
          await this.jobs.update(job.id, { status: "failed", error: "缺少原始文章，无法恢复" });
          continue;
        }
        if (typeof (this.jobs as any).claim === "function") {
          const claimed = await this.claimJob(job.id);
          if (!claimed) continue;
        } else {
          await this.jobs.update(job.id, { status: "queued", stage: "服务重启后继续执行", error: "" });
        }
        void this.runScriptJob(job.id, job.input, typeof (this.jobs as any).claim === "function").catch((err) => {
          this.stopHeartbeat(job.id);
          void this.jobs.update(job.id, {
            status: "failed",
            stage: "失败",
            error: String((err as Error)?.message ?? err),
          });
        });
      }
    } catch (err) {
      console.warn(`[videogen-script] resume skipped (DB unavailable): ${String((err as Error)?.message ?? err).slice(0, 240)}`);
    }
  }

  private async runScriptJob(jobId: string, input: AdaptArticleArgs, alreadyClaimed = false): Promise<VideogenScriptResult> {
    const hasClaimApi = typeof (this.jobs as any).claim === "function";
    if (hasClaimApi && !alreadyClaimed) {
      const claimed = await this.claimJob(jobId);
      if (!claimed) return (await this.jobs.get(jobId)) as any;
    }
    if (hasClaimApi) this.startHeartbeat(jobId);
    const article = String(input.article ?? "").trim();
    const sections = splitScriptSections(article, SCRIPT_SECTION_CHARS);
    const narration = resolveNarrationConfig(input);
    const request: ProposePlanInput = {
      brief: article,
      // Kept only as an optional hint for the offline fallback. The LLM is
      // explicitly told to decide the shot count from the writing.
      sceneCount: Number(input.sceneCount) > 0 ? Math.round(Number(input.sceneCount)) : undefined,
      aspectRatio: input.aspectRatio,
      styleHint: input.styleHint,
      language: input.language,
      narrationChars: narration.narrationChars,
      speechRatio: narration.speechRatio,
      narrationProfile: narration.narrationProfile,
    };
    const job = await this.jobs.get<AdaptArticleArgs, ScriptJobState>(jobId);
    const state: ScriptJobState = job?.state ?? {};
    if (state.result) {
      await this.jobs.update(jobId, { status: "done", stage: "完成", progress: 1, state, output: state.result });
      return state.result;
    }
    try {
      if (!state.plan) {
        if (!hasOpencodeCredentials(this.client)) {
          const offline = this.fallback(article, request, input);
          await this.jobs.update(jobId, {
            status: "done",
            stage: "离线分镜",
            progress: 1,
            state: { ...state, result: offline },
            output: offline,
          });
          return offline;
        }

        // The split algorithm can change between server versions. If the
        // section count moved, old checkpoints no longer describe this article.
        if (state.sectionCount !== undefined && state.sectionCount !== sections.length) {
          state.sections = [];
          state.directed = undefined;
          state.scriptTitle = undefined;
          state.logline = undefined;
          state.synopsis = undefined;
        }
        state.sectionCount = sections.length;
        const completed = Array.isArray(state.sections) ? [...state.sections] : [];
        if (completed.length > sections.length) completed.length = sections.length;
        await this.jobs.update(jobId, {
          status: "running",
          stage: sections.length > 1
            ? `生成剧本与分镜（${completed.length}/${sections.length} 段）`
            : "生成剧本与分镜",
          progress: sections.length > 0 ? 0.05 + 0.35 * (completed.length / sections.length) : 0.05,
          state,
          error: "",
        });

        for (let index = completed.length; index < sections.length; index += 1) {
          const section = sections[index]!;
          const generated = await this.generateSection(
            section,
            sections.length,
            completed,
            input,
            request,
            0,
          );
          completed.push({
            index,
            plan: generated.plan,
            title: generated.title,
            logline: generated.logline,
            synopsis: generated.synopsis,
          });
          state.sections = completed;
          state.scriptTitle = state.scriptTitle || generated.title;
          state.logline = state.logline || generated.logline;
          state.synopsis = state.synopsis || generated.synopsis;
          await this.jobs.update(jobId, {
            stage: sections.length > 1
              ? `剧本与分镜已生成（${index + 1}/${sections.length} 段）`
              : "剧本与分镜已生成",
            progress: 0.05 + 0.35 * ((index + 1) / sections.length),
            state,
          });
        }

        state.plan = mergeScriptSectionPlans(
          completed.map((checkpoint) => checkpoint.plan),
          input.title || firstSentence(article),
        );
        state.scriptTitle = state.scriptTitle || completed[0]?.title;
        state.logline = state.logline || completed[0]?.logline;
        state.synopsis = state.synopsis || completed[0]?.synopsis;
        await this.jobs.update(jobId, { stage: "剧本与分镜已生成", progress: 0.4, state });
      }

      const plan = state.plan;
      if (!plan) throw new Error("剧本计划为空");
      if (!state.directed) {
        state.directed = await this.director.direct(plan, { skills: input.skills, text: input.title ?? input.article.slice(0, 200) });
        await this.jobs.update(jobId, { stage: "镜头提示词已锁定", progress: 0.7, state });
      }
      const withImages = applyKeyImages(state.directed, input.keyImages, input.keyImageMode);
      let auditedPlan = withImages;
      if (this.planAudit) {
        try {
          const audit = await this.planAudit.audit(withImages, { semantic: false });
          auditedPlan = Object.assign(withImages, { audit }) as VideogenPlan;
          (state as Record<string, unknown>).audit = audit;
        } catch (err) {
          this.logger.warn(`剧本分镜 Pre-flight 审核失败（不阻断）: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
        }
      }
      const script: VideogenScript = {
        title: state.scriptTitle || auditedPlan.options.title,
        logline: state.logline ?? "",
        synopsis: state.synopsis ?? article.slice(0, 300),
        characters: auditedPlan.characters ?? [],
        scenes: auditedPlan.scenes,
      };
      const done: VideogenScriptResult = {
        script: { ...script, scenes: auditedPlan.scenes },
        plan: auditedPlan,
      };
      await this.jobs.update(jobId, {
        status: "done",
        stage: "完成",
        progress: 1,
        state: { ...state, result: done },
        output: done,
      });
      return done;
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 500);
      await this.jobs.update(jobId, { status: "failed", stage: "失败", error: message, state });
      this.logger.warn(`文章改编失败，使用离线分镜兜底: ${message.slice(0, 240)}`);
      return this.fallback(article, request, input);
    } finally {
      if (hasClaimApi) this.stopHeartbeat(jobId);
    }
  }

  /**
   * Generate one article section. A section that cannot fit the model output
   * budget is split in half and retried, so sectioning is adaptive rather than
   * a new hidden shot cap. Only after the split fails do we use deterministic
   * local shots for that section.
   */
  private async generateSection(
    section: ScriptSection,
    sectionCount: number,
    previous: ScriptSectionCheckpoint[],
    input: AdaptArticleArgs,
    request: ProposePlanInput,
    depth: number,
  ): Promise<Omit<ScriptSectionCheckpoint, "index">> {
    try {
      return await this.completeSection(section, sectionCount, previous, input, request);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      const canSplit =
        depth < 3 &&
        section.text.length > MIN_SCRIPT_SPLIT_CHARS &&
        this.isOutputLimitError(message);
      if (canSplit) {
        this.logger.warn(
          `剧本分段 ${section.index + 1} 输出超限，拆分为更小段重试: ${message.slice(0, 200)}`,
        );
        const half = Math.max(MIN_SCRIPT_SPLIT_CHARS, Math.ceil(section.text.length / 2));
        const parts = splitScriptSections(section.text, half);
        const retryParts = parts.length > 1
          ? parts
          : [
              { index: 0, text: section.text.slice(0, half) },
              { index: 1, text: section.text.slice(half) },
            ].filter((part) => part.text.trim());
        const generated: Array<Omit<ScriptSectionCheckpoint, "index">> = [];
        let context = [...previous];
        for (const part of retryParts) {
          const result = await this.generateSection(
            { index: section.index, text: part.text },
            sectionCount,
            context,
            input,
            request,
            depth + 1,
          );
          generated.push(result);
          context = [
            ...context,
            {
              index: section.index,
              plan: result.plan,
              title: result.title,
              logline: result.logline,
              synopsis: result.synopsis,
            },
          ];
        }
        const merged = mergeScriptSectionPlans(
          generated.map((result) => result.plan),
          section.text.slice(0, 120),
        );
        return {
          plan: merged,
          title: generated[0]?.title,
          logline: generated[0]?.logline,
          synopsis: generated[0]?.synopsis,
        };
      }

      this.logger.warn(
        `剧本分段 ${section.index + 1} 生成失败，使用离线分镜: ${message.slice(0, 240)}`,
      );
      const offline = this.fallback(
        section.text,
        { ...request, brief: section.text, sceneCount: undefined },
        input,
      );
      return {
        plan: offline.plan,
        title: offline.script.title,
        logline: offline.script.logline,
        synopsis: offline.script.synopsis,
      };
    }
  }

  private async completeSection(
    section: ScriptSection,
    sectionCount: number,
    previous: ScriptSectionCheckpoint[],
    input: AdaptArticleArgs,
    request: ProposePlanInput,
  ): Promise<Omit<ScriptSectionCheckpoint, "index">> {
    const isFirst = previous.length === 0;
    const priorCharacters = previous.flatMap((checkpoint) => checkpoint.plan.characters ?? []);
    const continuityBible = previous
      .map((checkpoint) => checkpoint.plan.continuityBible)
      .find(Boolean);
    const previousScenes = previous
      .flatMap((checkpoint) => checkpoint.plan.scenes)
      .slice(-3)
      .map((scene) => ({
        index: scene.index,
        narration: scene.narration,
        visualPrompt: scene.visualPrompt,
        motion: scene.motion,
      }));
    const narrationProfile = String(request.narrationProfile ?? "").trim() || DEFAULT_NARRATION_PROFILE;
    const speechRatio = Number(request.speechRatio) > 0 ? Number(request.speechRatio) : DEFAULT_SPEECH_RATIO;
    const wholeNarrationChars = Number(request.narrationChars) > 0 ? Number(request.narrationChars) : DEFAULT_NARRATION_CHARS;
    const wholeArticleChars = Math.max(1, String(request.brief ?? "").length);
    const sectionNarrationChars = sectionCount > 1
      ? Math.max(120, Math.round(wholeNarrationChars * (section.text.length / wholeArticleChars)))
      : wholeNarrationChars;
    const sectionRequest: ProposePlanInput = {
      ...request,
      brief: section.text,
      sceneCount: undefined,
      narrationChars: sectionNarrationChars,
      speechRatio,
      narrationProfile,
    };

    const structured = await completeStructuredJson(this.client, {
      maxTokens: SCRIPT_SECTION_MAX_TOKENS,
      reasoningEffort: "low",
      messages: [
        {
          role: "system",
          content: this.sectionSystemPrompt(
            section,
            sectionCount,
            isFirst,
            input,
            sectionNarrationChars,
            speechRatio,
            narrationProfile,
          ),
        },
        {
          role: "user",
          content: JSON.stringify({
            title: input.title,
            // Soft whole-film reference only; the model decides per section.
            targetDurationSec: input.targetDurationSec,
            sceneCountHint: input.sceneCount,
            aspectRatio: input.aspectRatio,
            styleHint: input.styleHint,
            language: input.language,
            narrationProfile,
            speechRatio,
            // Target narration characters for THIS section (whole film split by article length).
            targetNarrationChars: sectionNarrationChars,
            sectionIndex: section.index + 1,
            sectionCount,
            article: section.text,
            ...(isFirst
              ? {}
              : {
                  continuityBible,
                  characters: priorCharacters,
                  previousScenes,
                  instruction:
                    "只改编本段：输出本段对应的 scenes 与新增 characters；已有角色必须沿用相同 id 和逐字一致的外观；不要重复前面已经拍过的场景。",
                }),
          }),
        },
      ],
      label: sectionCount > 1
        ? `剧本分镜（第 ${section.index + 1}/${sectionCount} 段）`
        : "剧本分镜",
      extract: (content) => extractPlanJson(content),
      validate: (raw) => {
        const record = raw && typeof raw === "object"
          ? raw as Record<string, unknown>
          : {};
        if (!isFirst && priorCharacters.length) {
          // A later section may reference a character defined earlier. Add the
          // prior bible before validation so those ids are not filtered out.
          const existing = Array.isArray(record.characters) ? record.characters : [];
          record.characters = [...priorCharacters, ...existing];
        }
        return validatePlan(record, sectionRequest);
      },
      onRepair: (error, attempt) =>
        this.logger.warn(
          `剧本分镜 JSON 不合法（第 ${attempt} 次修复）: ${error.slice(0, 200)}`,
        ),
    });
    const payload = structured.raw as Record<string, unknown>;
    return {
      plan: structured.value,
      title:
        String(payload.title ?? structured.value.options.title).trim().slice(0, 120) ||
        structured.value.options.title,
      logline: String(payload.logline ?? "").trim().slice(0, 240),
      synopsis: String(payload.synopsis ?? "").trim().slice(0, 1_200),
    };
  }

  private sectionSystemPrompt(
    section: ScriptSection,
    sectionCount: number,
    isFirst: boolean,
    input: AdaptArticleArgs,
    targetNarrationChars: number,
    speechRatio: number,
    narrationProfile: string,
  ): string {
    const skills = input.skills;
    const keyImageMode = input.keyImageMode;
    const speechPercent = Math.round(speechRatio * 100);
    const speechSec = Math.round(targetNarrationChars / NARRATION_CHARS_PER_SEC);
    const totalSec = Math.round(speechSec / speechRatio);
    const format = isFirst
      ? `只输出严格 JSON，不要 Markdown：{title,logline,synopsis,options:{title,aspectRatio,fps,resolution,language,ttsVoiceId},continuityBible,characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo,emotion,characters}],estimatedDurationSec}。fps 默认 24（只能 24/30/60）；resolution 默认 480（审片档，可选 480/720/1080/2160）；aspectRatio 只能 16:9/9:16/1:1/4:5；emotion 用 neutral/calm；ttsVoiceId 留空。`
      : `只输出严格 JSON，不要 Markdown：{scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo,emotion,characters}],characters:[{id,name,appearance,anchorPrompt,seed}]}。characters 只列本段新增人物，已有角色不要重复定义；本段 scene.index 从 0 开始，系统会统一重排。`;
    return [
      "你是短视频编剧兼导演。用户会给一篇文章（长文会按顺序分段给你），你要把它改写成可直接拍摄的口语化短片剧本与分镜计划。",
      "改编原则：不照抄原文，不逐句复述；提炼核心事实，重构成『钩子 → 展开 → 收束』的短视频叙事。旁白要口语化、松弛自然、带轻微日常对话感，语气平实不夸张；短句为主（每句尽量不超过 18 字），长句拆短；情绪强度 0.5–0.6。",
      "对应原则：每个镜头的 narration（台词）必须和 visualPrompt（画面动作）一一对应，观众听到的话能在画面里看到。",
      "角色原则：识别全片反复出现的人物，为每人写固定外观（年龄、发型、脸型、服装、体态）与锚点肖像提示词；同一人物在所有镜头中的描述必须逐字一致。",
      "分镜原则：每个镜头必须是可实拍的写实动态画面（地点、时间、天气、人物、动作、道具、光源方向、景别、焦段）；镜头之间有景别递进、动作匹配或视线匹配；全片复用同一 continuityBible。requiresVideo 必须为 true。",
      "镜头数量原则：本段需要几个镜头就写几个镜头，完全由台词和关键分镜的需要决定；禁止套用固定镜头数，禁止为了压缩数量删掉关键信息，也禁止为了凑数重复画面。场景时长按台词长度与动作需要决定，不设固定上限。",
      `若输入里给了 sceneCountHint 或 targetDurationSec，它们只是全片参考目标，不是上限；镜头数量和单镜时长仍由本段台词与分镜需要决定。`,
      `旁白体量与节奏原则：本段 narration（台词/解说词）合计目标约 ${targetNarrationChars} 字，风格为「${narrationProfile}」——通用解说/图文风格，口语化自然语速、信息密度稳定、用画面可对应的具体事实与例子展开；说话时间约占全片 ${speechPercent}%（本段台词朗读约 ${speechSec} 秒，全片节奏约 ${totalSec} 秒），因此每镜 durationSec 应比纯朗读时间略长，留出画面停顿与呼吸感（约 ${Math.max(0, 100 - speechPercent)}% 非说话时间）。各镜 narration 字数按本段目标分配，允许 ±10% 浮动，不要为凑字数重复或注水。`,
      "24fps 原则：默认 fps=24；按 24 帧连贯运动设计，通过关键帧/帧序列生成连贯画面，禁止静止图片感、禁止呆板 PPT 感。",
      "禁止：幻灯片、PPT、卡片、信息图、图表、画面内文字、字幕、logo、水印、卡通、动漫、插画、3D 渲染、静止图展示。",
      sectionCount > 1
        ? `这是文章的第 ${section.index + 1}/${sectionCount} 段。只改编本段，不要提前拍后面段落的内容，也不要把前文重拍一遍。`
        : "",
      keyImageDirective(keyImageMode),
      CINEMATIC_LAW,
      resolveWorkflowSkillPrompt({
        workflow: "video-script",
        skills,
        text: section.text,
      }),
      format,
    ].filter(Boolean).join("\n");
  }

  /** A section failed because the model output was cut off, not because the gateway was down. */
  private isOutputLimitError(message: string): boolean {
    return /JSON|scenes|token|max_tokens|length|truncat|截断|超长|Unterminated/i.test(message);
  }

  private fallback(
    article: string,
    request: ProposePlanInput,
    input: AdaptArticleArgs,
  ): VideogenScriptResult {
    const plan = this.director.withDeterministicPacks(
      fallbackPlan({ ...request, brief: article }),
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
