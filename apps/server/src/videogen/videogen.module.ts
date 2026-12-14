import { Body, Controller, Get, Module, NotFoundException, OnModuleInit, Param, Post, Query, Res } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Response } from "express";
import type { AdaptArticleArgs, VideogenPlan } from "@openreel/plugin-sdk";
import { VideogenService } from "./videogen.service";
import { ProposalService, type ProposePlanInput } from "./proposal.service";
import { LocalComposeAdapter } from "./local-compose.adapter";
import { CinematicAdapter } from "./cinematic.adapter";
import { VideoEvalService } from "./video-eval.service";
import { ComfyUiService } from "./comfyui/service";
import { ComfyUiEnvironmentService } from "./comfyui/environment";
import { ComfyUiInstallerService } from "./comfyui/installer";
import { PromptDirectorService } from "./prompt-director.service";
import { ScriptService } from "./script.service";
import { LiveService } from "./live.service";
import { KeyframeAnimationService } from "./keyframe-animation.service";
import { ParallaxMotionService } from "./parallax-motion.service";
import { VideogenRegistry } from "../registry/registry.module";
import { LlmModule } from "../llm/llm.module";
import { ToolRegistry } from "../llm/tool-registry.service";
import { RenderModule } from "../render/render.module";
import { StorageModule } from "../storage/storage.module";
import { StorageService } from "../storage/storage.service";

@Controller("videogen")
export class VideogenController {
  constructor(
    private readonly videogen: VideogenService,
    private readonly proposals: ProposalService,
    private readonly registry: VideogenRegistry,
    private readonly evaluator: VideoEvalService,
    private readonly storage: StorageService,
    private readonly scripts: ScriptService,
    private readonly live: LiveService,
    private readonly keyframeAnimation: KeyframeAnimationService,
    private readonly comfyEnvironment: ComfyUiEnvironmentService,
    private readonly comfyInstaller: ComfyUiInstallerService,
    private readonly comfy: ComfyUiService,
  ) {}

  @Post("plans")
  plan(@Body() body: ProposePlanInput): Promise<VideogenPlan> {
    return this.proposals.proposePlan(body);
  }

  /** Article → screenplay + shot list + locked character/prompt packs. */
  @Post("scripts")
  adaptArticle(@Body() body: AdaptArticleArgs): Promise<unknown> {
    return this.scripts.adaptArticle(body);
  }

  /** Durable screenplay/storyboard jobs (SQLite-backed, resumed after restart). */
  @Get("script-jobs")
  scriptJobs(): unknown {
    return this.scripts.listJobs();
  }

  @Get("script-jobs/:id")
  scriptJob(@Param("id") id: string): unknown {
    return this.scripts.getJob(id);
  }

  @Post("script-jobs/:id/retry")
  retryScriptJob(@Param("id") id: string): unknown {
    return this.scripts.retry(id);
  }

  @Post("jobs")
  create(@Body() body: { plan: VideogenPlan; adapterId?: string; projectId?: string }): unknown {
    const job = this.videogen.create(body.plan, body.adapterId, body.projectId);
    this.videogen.start(job.id);
    return this.videogen.get(job.id);
  }

  /** Digital human / 口播直播台：text/md + face reference + outfit -> videogen job. */
  @Post("live")
  async createLive(@Body() body: { text: string; faceImage?: string; person?: string; outfit?: string; scene?: string; voiceId?: string; aspectRatio?: "16:9"|"9:16"|"1:1"; targetDurationSec?: number; projectId?: string; }): Promise<unknown> {
    const plan = await this.live.buildPlan(body);
    const job = this.videogen.create(plan, undefined, body.projectId);
    this.videogen.start(job.id);
    return this.videogen.get(job.id);
  }

  /** 一句话/MD -> 口语化脚本+分镜+关键帧/视频+配音配乐合成（全流程 opencode-go free 驱动） */
  @Post("pipeline")
  async pipeline(@Body() body: { text: string; title?: string; aspectRatio?: "16:9"|"9:16"|"1:1"|"4:5"; sceneCount?: number; targetDurationSec?: number; bgmMood?: "calm"|"uplifting"|"cinematic"|"none"; voiceId?: string; projectId?: string; }): Promise<unknown> {
    const result = await this.scripts.adaptArticle({
      article: body.text,
      title: body.title,
      sceneCount: body.sceneCount,
      targetDurationSec: body.targetDurationSec,
      aspectRatio: body.aspectRatio,
    });
    const plan = result.plan;
    if (body.bgmMood && body.bgmMood !== "none") plan.options.bgmRef = body.bgmMood;
    if (body.voiceId) plan.options.ttsVoiceId = body.voiceId;
    const job = this.videogen.create(plan, undefined, body.projectId);
    this.videogen.start(job.id);
    return { script: result.script, plan, job: this.videogen.get(job.id) };
  }

  @Get("jobs")
  list(@Query("projectId") projectId?: string): unknown {
    return this.videogen.list(projectId);
  }

  @Get("jobs/:id/events")
  events(@Param("id") id: string, @Res() res: Response): void {
    if (!this.videogen.get(id)) throw new NotFoundException(`videogen job ${id} not found`);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    let previous = "";
    const send = (): void => {
      const job = this.videogen.get(id);
      if (!job || res.writableEnded) return;
      const serialized = JSON.stringify(job);
      if (serialized !== previous) {
        previous = serialized;
        res.write(`data: ${serialized}\n\n`);
      }
      if (["done", "failed", "cancelled"].includes(job.state)) {
        clearInterval(poller);
        clearInterval(heartbeat);
        res.end();
      }
    };
    const poller = setInterval(send, 300);
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(": heartbeat\n\n"); }, 15000);
    res.on("close", () => { clearInterval(poller); clearInterval(heartbeat); });
    send();
  }

  @Get("jobs/:id")
  get(@Param("id") id: string): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return job;
  }

  /**
   * Anchors and storyboard stills produced for one job. Files live under the
   * job's upload dir; this only reports the ones that exist so the UI can show
   * the locked character faces and the per-shot keyframes.
   */
  @Get("jobs/:id/assets")
  assets(@Param("id") id: string): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    const dirName = `videogen-${id.slice(0, 8)}`;
    const dir = path.join(this.storage.uploadDir(), dirName);
    const url = (file: string): string => `/api/files/uploads/${dirName}/${encodeURIComponent(file)}`;
    const find = (base: string): string | undefined =>
      ["png", "jpg", "jpeg", "webp"].map((ext) => `${base}.${ext}`).find((file) => fs.existsSync(path.join(dir, file)));
    const characters = (job.plan.characters ?? []).map((character) => {
      const file = find(`anchor-${character.id}`);
      return {
        id: character.id,
        name: character.name,
        appearance: character.appearance,
        anchorUrl: file ? url(file) : undefined,
      };
    });
    const stills = job.plan.scenes
      .map((scene, position) => {
        const file = find(`scene-${Math.max(0, Math.round(scene.index ?? position))}-still`);
        return file ? { sceneIndex: scene.index ?? position, url: url(file) } : null;
      })
      .filter(Boolean);
    const lastFrames = job.plan.scenes
      .map((scene, position) => {
        const file = `clip-${position}-last.png`;
        return fs.existsSync(path.join(dir, file))
          ? { sceneIndex: scene.index ?? position, url: url(file) }
          : null;
      })
      .filter(Boolean);
    return { jobId: id, characters, stills, lastFrames };
  }

  @Post("jobs/:id/retry")
  retry(@Param("id") id: string): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return this.videogen.retry(id);
  }

  @Post("jobs/:id/scenes/:index")
  updateScene(
    @Param("id") id: string,
    @Param("index") index: string,
    @Body() body: Partial<import("@openreel/plugin-sdk").VideogenScenePlan>,
  ): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return this.videogen.updateScene(id, Number(index), body ?? {});
  }

  @Post("jobs/:id/scenes/:index/regenerate")
  regenerateScene(
    @Param("id") id: string,
    @Param("index") index: string,
    @Body() body: Partial<import("@openreel/plugin-sdk").VideogenScenePlan>,
  ): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return this.videogen.regenerateScene(id, Number(index), body ?? {});
  }

  @Post("jobs/:id/run")
  run(@Param("id") id: string): unknown {
    if (!this.videogen.get(id)) throw new NotFoundException(`videogen job ${id} not found`);
    this.videogen.start(id);
    return { ok: true, job: this.videogen.get(id) };
  }

  @Post("jobs/run/:id")
  runLegacy(@Param("id") id: string): unknown {
    return this.run(id);
  }

  @Get("avatars")
  avatars(): unknown {
    return this.registry.avatars;
  }

  @Get("adapters")
  adapters(): unknown {
    const available = this.registry.list().map((adapter) => ({ id: adapter.id, label: adapter.label }));
    // Keep local-compose visible as a reliable fallback (works without image/video models).
    return available;
  }

  /** Internal pipeline / MCP bridge: run an API-format workflow under the shared GPU mutex. */
  @Post("comfy/run")
  async comfyRun(@Body() body: {
    workflow?: Record<string, unknown>;
    templateFile?: string;
    values?: Record<string, string | number>;
    output?: string;
  }): Promise<unknown> {
    const dir = path.join(this.storage.uploadDir(), "comfy");
    this.storage.ensureDir(dir);
    const output = body?.output ? path.resolve(body.output) : path.join(dir, `run-${Date.now()}.png`);
    const result = await this.comfy.runTemplate({
      workflow: body?.workflow,
      templateFile: body?.templateFile ? path.resolve(body.templateFile) : undefined,
      values: body?.values,
      output,
    });
    const dataDir = path.dirname(this.storage.uploadDir());
    const rel = path.relative(dataDir, result.path).replace(/\\/g, "/");
    return { ...result, url: `/api/files/${rel.replace(/^\/+/, "")}` };
  }

  /** Read-only ComfyUI environment probe (nodes, custom_nodes dir, Python). */
  @Get("comfyui/environment")
  comfyUiEnvironment(): Promise<unknown> {
    return this.comfyEnvironment.probe();
  }

  /** Dry-run custom-node install plan; returns a one-time confirmation token. */
  @Post("comfyui/install/plan")
  comfyUiInstallPlan(@Body() body: { nodeClasses?: string[]; workflowFile?: string }): Promise<unknown> {
    return this.comfyInstaller.plan(body ?? {});
  }

  /** Execute a confirmed plan (whitelisted sources, rollback on failure). */
  @Post("comfyui/install/execute")
  comfyUiInstallExecute(@Body() body: { planId?: string; confirmationToken?: string }): Promise<unknown> {
    return this.comfyInstaller.execute({
      planId: String(body?.planId ?? ""),
      confirmationToken: String(body?.confirmationToken ?? ""),
    });
  }

  /**
   * Animate existing keyframe image(s) into a 24fps video clip.
   * Priority: ComfyUI I2V/FLF2V (local) -> configured VIDEO_* I2V -> local frame interpolation.
   * Accepts absolute paths or /api/files/... URLs/paths returned by this server.
   */
  @Post("animate")
  async animate(@Body() body: {
    keyframes: string[];
    prompt?: string;
    negativePrompt?: string;
    width?: number;
    height?: number;
    fps?: number;
    durationSec?: number;
    seed?: number;
    motion?: string;
    outputName?: string;
  }): Promise<unknown> {
    const keyframes = Array.isArray(body?.keyframes) ? body.keyframes.map((v) => this.resolveMediaPath(String(v ?? ""))) : [];
    if (keyframes.length === 0) throw new NotFoundException("keyframes 不能为空");
    const outDir = path.join(this.storage.uploadDir(), "animations");
    this.storage.ensureDir(outDir);
    const name = String(body?.outputName ?? `animate-${Date.now()}`).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || `animate-${Date.now()}`;
    const output = path.join(outDir, name.endsWith(".mp4") ? name : `${name}.mp4`);
    const result = await this.keyframeAnimation.animate({
      keyframes,
      prompt: String(body?.prompt ?? "cinematic motion, natural movement, stable camera, high quality"),
      negativePrompt: body?.negativePrompt ? String(body.negativePrompt) : undefined,
      width: body?.width ? Number(body.width) : undefined,
      height: body?.height ? Number(body.height) : undefined,
      fps: body?.fps ? Number(body.fps) : undefined,
      durationSec: body?.durationSec ? Number(body.durationSec) : undefined,
      seed: body?.seed !== undefined ? Number(body.seed) : undefined,
      motion: body?.motion ? String(body.motion) : undefined,
      output,
    });
    const dataDir = path.dirname(this.storage.uploadDir());
    const rel = path.relative(dataDir, result.output).replace(/\\/g, "/");
    return {
      ...result,
      videoUrl: `/api/files/${rel.replace(/^\/+/, "")}`,
    };
  }

  /** Audio-driven talking head: presenter frame + narration audio -> lip-synced MP4. */
  @Post("lipsync")
  async lipSync(@Body() body: { image: string; audio: string; prompt?: string; fps?: number; outputName?: string }): Promise<unknown> {
    const image = this.resolveMediaPath(String(body?.image ?? ""));
    const audio = this.resolveMediaPath(String(body?.audio ?? ""));
    const outDir = path.join(this.storage.uploadDir(), "lipsync");
    this.storage.ensureDir(outDir);
    const name = String(body?.outputName ?? `lipsync-${Date.now()}`).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || `lipsync-${Date.now()}`;
    const output = path.join(outDir, name.endsWith(".mp4") ? name : `${name}.mp4`);
    const result = await this.comfy.generateLipSync({
      image,
      audio,
      prompt: body?.prompt ? String(body.prompt) : undefined,
      fps: body?.fps ? Number(body.fps) : undefined,
      output,
    });
    const dataDir = path.dirname(this.storage.uploadDir());
    return { ...result, videoUrl: `/api/files/${path.relative(dataDir, result.path).replace(/\\/g, "/")}` };
  }

  private resolveMediaPath(value: string): string {
    const raw = String(value ?? "").trim();
    if (!raw) return raw;
    // /api/files/uploads/foo.png -> <dataDir>/uploads/foo.png
    const filesPrefix = "/api/files/";
    if (raw.startsWith(filesPrefix)) {
      const dataDir = path.dirname(this.storage.uploadDir());
      return path.join(dataDir, raw.slice(filesPrefix.length));
    }
    if (raw.startsWith("uploads/") || raw.startsWith("jobs/")) {
      const dataDir = path.dirname(this.storage.uploadDir());
      return path.join(dataDir, raw);
    }
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      // remote URL not supported as local keyframe path; caller should download first.
      throw new Error(`不支持直接使用远程 URL 作为关键帧，请先下载到本地: ${raw}`);
    }
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }

  /** Re-run the quality self-check on an existing finished job. */
  @Post("jobs/:id/eval")
  async reevaluate(@Param("id") id: string): Promise<unknown> {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    if (!job.videoUrl) throw new NotFoundException(`videogen job ${id} has no finished video`);
    const outputPath = path.join(this.storage.jobsDir(), path.basename(job.videoUrl!));
    const evalDir = path.join(this.storage.uploadDir(), `videogen-eval-${id.slice(0, 8)}`);
    const report = await this.evaluator.evaluate(outputPath, job.plan, evalDir);
    this.videogen.update(id, { eval: report, stage: `质量 ${report.score} 分${report.passed ? " · 通过" : " · 待优化"}` });
    return this.videogen.get(id);
  }

  @Get("jobs/:id/publish-pack")
  publishPack(@Param("id") id: string): unknown {
    const job = this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    const scenes = job.plan.scenes ?? [];
    let cursor = 0;
    const srtLines: string[] = [];
    scenes.forEach((scene, i) => {
      const start = cursor;
      const dur = Math.max(0.5, Number(scene.durationSec) || 3);
      const end = cursor + dur;
      cursor = end;
      const text = String(scene.subtitle ?? scene.narration ?? "").trim();
      if (!text) return;
      srtLines.push(String(srtLines.length/4 + 1));
      srtLines.push(`${fmtSrt(start)} --> ${fmtSrt(end)}`);
      srtLines.push(text);
      srtLines.push("");
    });
    return {
      jobId: job.id,
      title: job.plan.options.title,
      description: scenes.map((s, i) => `${i + 1}. ${String(s.narration ?? "").trim()}`).join("\n"),
      tags: ["OpenReel", "AI视频", "电影级"],
      videoUrl: job.videoUrl,
      durationSec: job.durationSec ?? job.plan.estimatedDurationSec,
      subtitles: { srt: srtLines.join("\n") },
      coverSuggestion: scenes[0]?.visualPrompt ?? "",
    };
  }
}

function fmtSrt(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const mm = ms % 1000;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")},${String(mm).padStart(3,"0")}`;
}

@Module({
  imports: [LlmModule, RenderModule, StorageModule],
  controllers: [VideogenController],
  providers: [
    VideogenService,
    ProposalService,
    CinematicAdapter,
    LocalComposeAdapter,
    VideoEvalService,
    ComfyUiService,
    ComfyUiEnvironmentService,
    ComfyUiInstallerService,
    PromptDirectorService,
    ScriptService,
    LiveService,
    ParallaxMotionService,
    KeyframeAnimationService,
  ],
  exports: [VideogenService, ProposalService, ScriptService, LiveService, ComfyUiService, KeyframeAnimationService, ParallaxMotionService],
})
export class VideogenModule implements OnModuleInit {
  constructor(
    private readonly registry: VideogenRegistry,
    private readonly cinematic: CinematicAdapter,
    private readonly localCompose: LocalComposeAdapter,
    private readonly tools: ToolRegistry,
    private readonly proposals: ProposalService,
    private readonly videogen: VideogenService,
    private readonly storage: StorageService,
    private readonly evaluator: VideoEvalService,
    private readonly scripts: ScriptService,
    private readonly comfyEnvironment: ComfyUiEnvironmentService,
    private readonly comfyInstaller: ComfyUiInstallerService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.cinematic);
    this.registry.register(this.localCompose);
    this.tools.register({
      name: "propose_videogen_plan",
      description: "根据brief生成分镜视频计划",
      parameters: { type: "object", properties: { brief: { type: "string" }, sceneCount: { type: "number" }, aspectRatio: { type: "string" }, styleHint: { type: "string" }, language: { type: "string" }, skills: { type: "array", items: { type: "string" }, description: "要加载的创作技能，默认自动加载资深导演技能" }, keyImages: { type: "array", items: { type: "string" }, description: "用户关键图片（/api/files/... 或绝对路径）" }, keyImageMode: { type: "string", enum: ["auto", "keyframe", "reference"] } }, required: ["brief", "sceneCount"] },
      execute: async (args) => this.proposals.proposePlan({
        brief: String(args.brief ?? ""), sceneCount: Number(args.sceneCount ?? 4),
        aspectRatio: args.aspectRatio as ProposePlanInput["aspectRatio"], styleHint: args.styleHint ? String(args.styleHint) : undefined,
        language: args.language ? String(args.language) : undefined,
        skills: Array.isArray(args.skills) ? args.skills.map(String) : undefined,
        keyImages: Array.isArray(args.keyImages) ? args.keyImages.map(String) : undefined,
        keyImageMode: args.keyImageMode === "keyframe" || args.keyImageMode === "reference" ? args.keyImageMode : undefined,
      }),
    });
    // Restore jobs interrupted by a server restart before registering tools so
    // the adapters above are ready when execute() resolves them.
    this.scripts.resumeAfterRestart();
    this.videogen.resumeAfterRestart();
    this.tools.register({
      name: "adapt_article_to_video",
      description: "把用户粘贴的文章改编成短片剧本与分镜计划（自动识别角色、锁定形象、生成可直接渲染的提示词），返回后以卡片展示供用户确认",
      parameters: {
        type: "object",
        properties: {
          article: { type: "string", description: "原文全文" },
          title: { type: "string" },
          targetDurationSec: { type: "number" },
          sceneCount: { type: "number" },
          aspectRatio: { type: "string" },
          styleHint: { type: "string" },
          language: { type: "string" },
          keyImages: { type: "array", items: { type: "string" }, description: "用户提供的关键图片（/api/files/... URL 或绝对路径），按顺序对应镜头" },
          keyImageMode: { type: "string", enum: ["auto", "keyframe", "reference"], description: "关键图片用法：auto 自动判断，keyframe 逐镜作为关键帧，reference 作为画面参考" },
        },
        required: ["article"],
      },
      execute: async (args) => {
        const article = String(args.article ?? "").trim();
        if (!article) throw new Error("文章不能为空");
        const result = await this.scripts.adaptArticle({
          article,
          title: args.title ? String(args.title) : undefined,
          targetDurationSec: Number(args.targetDurationSec) || undefined,
          sceneCount: Number(args.sceneCount) || undefined,
          aspectRatio: args.aspectRatio as AdaptArticleArgs["aspectRatio"],
          styleHint: args.styleHint ? String(args.styleHint) : undefined,
          language: args.language ? String(args.language) : undefined,
          keyImages: Array.isArray(args.keyImages) ? args.keyImages.map(String) : undefined,
          keyImageMode: args.keyImageMode === "keyframe" || args.keyImageMode === "reference" ? args.keyImageMode : undefined,
        });
        return { script: result.script, plan: result.plan };
      },
    });
    this.tools.register({
      name: "create_videogen_job",
      description: "创建并排队执行视频生成任务",
      parameters: { type: "object", properties: { plan: { type: "object" }, adapterId: { type: "string" } }, required: ["plan"] },
      execute: async (args) => {
        const job = this.videogen.create(args.plan as VideogenPlan, args.adapterId ? String(args.adapterId) : undefined);
        this.videogen.start(job.id);
        return this.videogen.get(job.id);
      },
    });
    this.tools.register({
      name: "get_videogen_job",
      description: "查询视频生成任务状态",
      parameters: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
      execute: async (args) => {
        const job = this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        return job;
      },
    });
    this.tools.register({
      name: "evaluate_videogen_job",
      description: "对已生成的视频启动质量自检（eval）：检查帧率/分辨率/静止感/可观看性并给出评分与改进建议",
      parameters: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
      execute: async (args) => {
        const job = this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        if (!job.videoUrl) throw new Error("视频尚未生成完成，无法自检");
        const outputPath = path.join(this.storage.jobsDir(), path.basename(job.videoUrl));
        const evalDir = path.join(this.storage.uploadDir(), `videogen-eval-${job.id.slice(0, 8)}`);
        const report = await this.evaluator.evaluate(outputPath, job.plan, evalDir);
        this.videogen.update(job.id, { eval: report, stage: `质量 ${report.score} 分${report.passed ? " · 通过" : " · 待优化"}` });
        return { jobId: job.id, eval: report };
      },
    });
    this.tools.register({
      name: "revise_videogen_plan",
      description: "用户想修改某个已生成的视频成片时调用：按 job id 取原分镜计划，结合用户的修改要求生成修订后的新计划（返回的计划会以卡片展示，用户确认后创建新任务渲染）",
      parameters: { type: "object", properties: { jobId: { type: "string" }, feedback: { type: "string" } }, required: ["jobId", "feedback"] },
      execute: async (args) => {
        const job = this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        const feedback = String(args.feedback ?? "");
        const revised = await this.proposals.revisePlan(job.plan, feedback);
        return { basedOn: job.id, originalTitle: job.plan?.options?.title, plan: revised };
      },
    });
    // Read-only probe + dry-run plan: the agent may inspect and propose, but
    // never installs anything itself (execute needs a user confirmation token).
    this.tools.register({
      name: "probe_comfyui_environment",
      description: "探查本地 ComfyUI 状态：版本、Python、已装节点、custom_nodes 目录与可写性、口型驱动工作流是否就绪",
      parameters: { type: "object", properties: {} },
      execute: async () => this.comfyEnvironment.probe(),
    });
    this.tools.register({
      name: "plan_comfyui_node_install",
      description: "为缺失的 ComfyUI 节点生成 dry-run 安装计划（不会安装）。真正安装需用户确认后由 /api/videogen/comfyui/install/execute 执行",
      parameters: {
        type: "object",
        properties: {
          nodeClasses: { type: "array", items: { type: "string" }, description: "缺失的节点类名" },
          workflowFile: { type: "string", description: "也可以传入工作流 JSON 路径，自动比对缺失节点" },
        },
      },
      execute: async (args) => this.comfyInstaller.plan({
        nodeClasses: Array.isArray(args.nodeClasses) ? args.nodeClasses.map(String) : undefined,
        workflowFile: args.workflowFile ? String(args.workflowFile) : undefined,
      }),
    });
  }
}
