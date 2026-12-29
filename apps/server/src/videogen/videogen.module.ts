import { BadRequestException, Body, ConflictException, Controller, Get, Module, NotFoundException, OnModuleInit, Param, Post, Query, Res } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type { Response } from "express";
import type { AdaptArticleArgs, VideogenPlan } from "@openreel/plugin-sdk";
import { probeVideoDurationUse } from "../render/ffmpeg.utils";
import { markLegacy } from "../common/legacy-api";
import { builtinTtsContext, resolveTts } from "../tts/adapter-context";
import { ensureTerminalPunctuationForSpeech, toSpokenNarration } from "../tts/spoken-text";
import { applyPronunciationMap } from "../tts/tts-pronunciation";
import { VideogenService } from "./videogen.service";
import { ProposalService, type ProposePlanInput } from "./proposal.service";
import { LocalComposeAdapter } from "./local-compose.adapter";
import { CinematicAdapter } from "./cinematic.adapter";
import { VideoEvalService } from "./video-eval.service";
import { ComfyUiService } from "./comfyui/service";
import { FastmetalService } from "./fastmetal/service";
import { detectDeviceProfile } from "./device-route";
import { ComfyUiEnvironmentService } from "./comfyui/environment";
import { ComfyUiInstallerService } from "./comfyui/installer";
import { PromptDirectorService } from "./prompt-director.service";
import { PlanAuditService } from "./plan-audit.service";
import { ScriptService } from "./script.service";
import { LiveService } from "./live.service";
import { PptService } from "./ppt.service";
import { VideoPostprocessService, type ExtractClipsInput } from "./video-postprocess.service";
import { LookService } from "../render/look.service";
import { KeyframeAnimationService } from "./keyframe-animation.service";
import { ParallaxMotionService } from "./parallax-motion.service";
import { RegistryModule, VideogenRegistry, TtsRegistry } from "../registry/registry.module";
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
    private readonly ppt: PptService,
    private readonly postprocess: VideoPostprocessService,
    private readonly keyframeAnimation: KeyframeAnimationService,
    private readonly comfyEnvironment: ComfyUiEnvironmentService,
    private readonly comfyInstaller: ComfyUiInstallerService,
    private readonly comfy: ComfyUiService,
    private readonly ttsRegistry: TtsRegistry,
    private readonly planAudit: PlanAuditService,
  ) {}

  @Post("plans")
  plan(@Body() body: ProposePlanInput): Promise<VideogenPlan> {
    return this.proposals.proposePlan(body);
  }

  /** Gate 1 pre-flight audit: rules + optional free-pool LLM semantic alignment check. */
  @Post("plans/audit")
  auditPlan(@Body() body: { plan: VideogenPlan; semantic?: boolean }): Promise<unknown> {
    if (!body?.plan) throw new BadRequestException("缺少 plan");
    return this.planAudit.audit(body.plan, { semantic: body.semantic });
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
  async create(@Body() body: { plan: VideogenPlan; adapterId?: string; projectId?: string }): Promise<unknown> {
    const job = await this.videogen.create(body.plan, body.adapterId, body.projectId);
    await this.videogen.start(job.id);
    return await this.videogen.get(job.id);
  }

  /** Digital human / 口播直播台：text/md + face reference + outfit -> videogen job. */
  @Post("live")
  async createLive(@Body() body: { text: string; faceImage?: string; person?: string; outfit?: string; scene?: string; voiceId?: string; aspectRatio?: "16:9"|"9:16"|"1:1"; targetDurationSec?: number; projectId?: string; skills?: ProposePlanInput["skills"]; }): Promise<unknown> {
    const plan = await this.live.buildPlan(body);
    const job = await this.videogen.create(plan, undefined, body.projectId);
    await this.videogen.start(job.id);
    return await this.videogen.get(job.id);
  }

  /** 数字人预设（人设/服装/场景）+ 已保存参考脸列表。 */
  @Get("live/presets")
  livePresets(): unknown {
    return { presets: this.live.presets(), faces: this.live.listReferenceFaces() };
  }

  /** 把上传的参考脸保存到本地头像库，后续可直接复用。 */
  @Post("live/faces")
  async saveLiveFace(@Body() body: { url?: string; uploadId?: string; name?: string }): Promise<unknown> {
    let source: string | null = null;
    if (body?.uploadId) {
      source = (await this.storage.get(String(body.uploadId))).path;
    } else {
      const ref = String(body?.url ?? "").trim();
      if (!ref) throw new BadRequestException("url 或 uploadId 不能为空");
      source = this.resolveMediaPath(ref);
    }
    if (!source || !fs.existsSync(source)) throw new NotFoundException("参考脸文件不存在");
    return this.live.saveReferenceFace(source, body?.name);
  }

  /** PPT + 口播：Markdown → 一屏一观点的幻灯片分镜（要点 + 口播稿）→ 可排队成片。 */
  @Post("ppt")
  async createPpt(
    @Body()
    body: {
      markdown: string;
      title?: string;
      slideCount?: number;
      aspectRatio?: "16:9" | "9:16" | "1:1" | "4:5";
      voiceId?: string;
      language?: string;
      skills?: AdaptArticleArgs["skills"];
      presenter?: import("@openreel/plugin-sdk").VideogenPresenter;
      createJob?: boolean;
      adapterId?: string;
      projectId?: string;
    },
  ): Promise<unknown> {
    const result = await this.ppt.generate(body);
    if (!body.createJob) return result;
    const job = await this.videogen.create(result.plan, body.adapterId, body.projectId);
    await this.videogen.start(job.id);
    return { ...result, job: await this.videogen.get(job.id) };
  }
  /** @deprecated 兼容路由，请改用 `POST /api/videogen/live`。 */
  @Post("voiceover")
  async createVoiceover(
    @Body() body: { text: string; faceImage?: string; person?: string; outfit?: string; scene?: string; voiceId?: string; aspectRatio?: "16:9"|"9:16"|"1:1"; targetDurationSec?: number; projectId?: string; skills?: ProposePlanInput["skills"]; },
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    markLegacy(res, "/api/videogen/live");
    return this.createLive(body);
  }

  /**
   * @deprecated 兼容路由，请改用 `POST /api/videogen/scripts` → `POST /api/videogen/jobs`。
   * 一句话/MD -> 口语化脚本+分镜+关键帧/视频+配音配乐合成（全流程 opencode-go free 驱动）
   */
  @Post("pipeline")
  async pipeline(
    @Body() body: { text: string; title?: string; aspectRatio?: "16:9"|"9:16"|"1:1"|"4:5"; sceneCount?: number; targetDurationSec?: number; bgmMood?: "calm"|"uplifting"|"cinematic"|"none"; voiceId?: string; projectId?: string; skills?: AdaptArticleArgs["skills"]; },
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    markLegacy(res, "/api/videogen/scripts + /api/videogen/jobs");
    const result = await this.scripts.adaptArticle({
      article: body.text,
      title: body.title,
      sceneCount: body.sceneCount,
      targetDurationSec: body.targetDurationSec,
      aspectRatio: body.aspectRatio,
      skills: body.skills,
    });
    const plan = result.plan;
    if (body.bgmMood && body.bgmMood !== "none") plan.options.bgmRef = body.bgmMood;
    if (body.voiceId) plan.options.ttsVoiceId = body.voiceId;
    const job = await this.videogen.create(plan, undefined, body.projectId);
    await this.videogen.start(job.id);
    return { script: result.script, plan, job: await this.videogen.get(job.id) };
  }

  @Get("jobs")
  async list(@Query("projectId") projectId?: string): Promise<unknown> {
    return await this.videogen.list(projectId);
  }

  @Get("jobs/:id/events")
  async events(@Param("id") id: string, @Res() res: Response): Promise<void> {
    if (!(await this.videogen.get(id))) throw new NotFoundException(`videogen job ${id} not found`);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    let previous = "";
    const send = async (): Promise<void> => {
      const job = await this.videogen.get(id);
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
    const poller = setInterval(() => void send(), 300);
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(": heartbeat\n\n"); }, 15000);
    res.on("close", () => { clearInterval(poller); clearInterval(heartbeat); });
    void send();
  }

  @Get("jobs/:id")
  async get(@Param("id") id: string): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return job;
  }

  /**
   * Anchors and storyboard stills produced for one job. Files live under the
   * job's upload dir; this only reports the ones that exist so the UI can show
   * the locked character faces and the per-shot keyframes.
   */
  @Get("jobs/:id/assets")
  async assets(@Param("id") id: string): Promise<unknown> {
    const job = await this.videogen.get(id);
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
  async retry(@Param("id") id: string): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return await this.videogen.retry(id);
  }

  @Post("jobs/:id/cancel")
  async cancel(@Param("id") id: string): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return await this.videogen.cancel(id);
  }

  /** 人工审核 480p 审片成片：通过后才解锁 720p 发布版。 */
  @Post("jobs/:id/review")
  async review(
    @Param("id") id: string,
    @Body() body: { status?: string; notes?: string },
  ): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    const status = String(body?.status ?? "").trim();
    if (!["pending", "approved", "rejected"].includes(status)) {
      throw new BadRequestException("审核状态必须是 pending / approved / rejected");
    }
    try {
      return await this.videogen.review(id, {
        status: status as "pending" | "approved" | "rejected",
        notes: body?.notes,
      });
    } catch (error) {
      throw new ConflictException(String((error as Error)?.message ?? error));
    }
  }

  /** 480p 审片（审核通过）→ 720p 发布版（ffmpeg lanczos 上采样 + H.264/AAC）。 */
  @Post("jobs/:id/upscale")
  async upscale(
    @Param("id") id: string,
    @Body() body?: { loudness?: import("@openreel/plugin-sdk").LoudnessSetting },
  ): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    const rendition = await this.postprocess.upscaleTo720(job, { loudness: body?.loudness });
    await this.videogen.update(id, {
      publishVideoPath: rendition.url.replace(/^\/api\/files\//, ""),
      publishRendition: rendition,
      stage: "审核通过 · 720p 发布版已生成",
    });
    return rendition;
  }

  /** 长成片 → 5 分钟以内短视频切片（默认 9:16 竖屏，供快手/抖音/小红书发布）。 */
  @Post("jobs/:id/clips")
  async clips(@Param("id") id: string, @Body() body: ExtractClipsInput): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return await this.postprocess.extractClips(job, body ?? {});
  }

  @Post("jobs/:id/scenes/:index")
  async updateScene(
    @Param("id") id: string,
    @Param("index") index: string,
    @Body() body: Partial<import("@openreel/plugin-sdk").VideogenScenePlan>,
  ): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return await this.videogen.updateScene(id, Number(index), body ?? {});
  }

  @Post("jobs/:id/scenes/:index/regenerate")
  async regenerateScene(
    @Param("id") id: string,
    @Param("index") index: string,
    @Body() body: Partial<import("@openreel/plugin-sdk").VideogenScenePlan>,
  ): Promise<unknown> {
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    return await this.videogen.regenerateScene(id, Number(index), body ?? {});
  }

  @Post("jobs/:id/scenes/:index/review")
  async reviewScene(
    @Param("id") id: string,
    @Param("index") index: string,
    @Body() body: { status?: "pending" | "approved" | "rejected"; notes?: string },
  ): Promise<unknown> {
    if (!(await this.videogen.get(id))) throw new NotFoundException(`videogen job ${id} not found`);
    if (!body || !["pending", "approved", "rejected"].includes(String(body.status))) {
      throw new BadRequestException("逐镜审核状态必须为 pending、approved 或 rejected");
    }
    try {
      return await this.videogen.reviewScene(id, Number(index), {
        status: body.status as "pending" | "approved" | "rejected",
        notes: body.notes,
      });
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : "逐镜审核失败");
    }
  }

  @Post("jobs/:id/compose-reviewed")
  async composeReviewedScenes(@Param("id") id: string): Promise<unknown> {
    if (!(await this.videogen.get(id))) throw new NotFoundException(`videogen job ${id} not found`);
    try {
      return await this.videogen.composeReviewedScenes(id);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : "逐镜审核后合成失败");
    }
  }

  @Post("jobs/:id/run")
  async run(@Param("id") id: string): Promise<unknown> {
    if (!(await this.videogen.get(id))) throw new NotFoundException(`videogen job ${id} not found`);
    await this.videogen.start(id);
    return { ok: true, job: await this.videogen.get(id) };
  }

  /** @deprecated 兼容路由，请改用 `POST /api/videogen/jobs/:id/run`。 */
  @Post("jobs/run/:id")
  runLegacy(
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    markLegacy(res, `/api/videogen/jobs/${id}/run`);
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

  /** Auto-detected hardware route (Intel legacy vs Apple Silicon/FastMetal). */
  @Get("device")
  device(): unknown {
    return detectDeviceProfile();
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
    const lipSync = this.comfy.lipSyncStatus();
    if (!lipSync.ready) throw new ConflictException(lipSync.reason ?? "口型驱动未配置");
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
    const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
    const [videoDurationSec, audioDurationSec, quality] = await Promise.all([
      probeVideoDurationUse(ffprobe, result.path).catch(() => undefined),
      probeVideoDurationUse(ffprobe, audio).catch(() => undefined),
      this.probeLipSyncQuality(result.path, audio),
    ]);
    const durationDriftSec =
      typeof videoDurationSec === "number" && typeof audioDurationSec === "number"
        ? Math.round((videoDurationSec - audioDurationSec) * 1000) / 1000
        : undefined;
    const warnings = [...quality.warnings];
    if (typeof durationDriftSec === "number" && Math.abs(durationDriftSec) > 1) {
      warnings.push(`音画时长偏差 ${durationDriftSec}s（>1s），请检查 lipsync 工作流输出时长`);
    }
    return {
      ...result,
      videoUrl: `/api/files/${path.relative(dataDir, result.path).replace(/\\/g, "/")}`,
      videoDurationSec,
      audioDurationSec,
      durationDriftSec,
      freezeRatio: quality.freezeRatio,
      blackRatio: quality.blackRatio,
      mouthMotionScore: quality.mouthMotionScore,
      ...(quality.mouthOpen ? { mouthOpen: quality.mouthOpen } : {}),
      ...(quality.audioSync ? { audioSync: quality.audioSync } : {}),
      warning: warnings[0],
      warnings: warnings.length ? warnings : undefined,
    };
  }

  /**
   * @deprecated 兼容路由，请改用 `POST /api/tts/synthesize` + `POST /api/videogen/lipsync`。
   * M6 口播一键编排（服务端单次调用）：
   * text/markdown -> TTS 口播音频 ->（可选）参考人像 lipsync 口型视频。
   */
  @Post("voiceover/run")
  async runVoiceover(
    @Body() body: {
      text?: string; markdown?: string; faceImage?: string; image?: string;
      voiceId?: string; speed?: number; emotion?: string; styleDegree?: number;
      promptWav?: string; fps?: number; prompt?: string; outputName?: string;
      adapterId?: string;
    },
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    markLegacy(res, "/api/tts/synthesize + /api/videogen/lipsync");
    const raw = String(body?.markdown ?? body?.text ?? "").trim();
    if (!raw) throw new NotFoundException("text/markdown 不能为空");
    const text = ensureTerminalPunctuationForSpeech(toSpokenNarration(applyPronunciationMap(raw.replace(/\s+/g, " "))).trim());
    const adapter = resolveTts(this.ttsRegistry, body.adapterId);
    const dir = this.storage.uploadDir();
    this.storage.ensureDir(dir);
    const base = `voiceover-${Date.now()}`;
    const voice = await adapter.synthesize(text, {
      voiceId: body.voiceId || "default",
      speed: body.speed,
      emotion: body.emotion,
      styleDegree: typeof body.styleDegree === "number" ? Math.max(0.3, Math.min(0.9, body.styleDegree)) : 0.55,
      promptWav: body.promptWav,
      format: "mp3",
    }, { dir, basename: base }, builtinTtsContext);
    const dataDir = path.dirname(this.storage.uploadDir());
    const audioUrl = `/api/files/${path.relative(dataDir, voice.audioPath).replace(/\\/g, "/")}`;
    const face = String(body?.faceImage ?? body?.image ?? "").trim();
    let video: unknown = undefined;
    if (face) {
      video = await this.composeVoiceoverCore({
        faceImage: face,
        audio: audioUrl,
        prompt: body?.prompt,
        fps: body?.fps,
        outputName: body?.outputName,
      });
    }
    return {
      kind: face ? "voiceover-full" : "voiceover-audio",
      text,
      chars: text.replace(/\s+/g, "").length,
      audio: { ...voice, audioPath: path.relative(dataDir, voice.audioPath).replace(/\\/g, "/"), url: audioUrl },
      video,
    };
  }

  /**
   * @deprecated 兼容路由，请改用 `POST /api/videogen/lipsync`。
   * 传入已生成的口播音频（`/api/tts/synthesize` 产物）与参考人像，返回口型同步视频。
   */
  @Post("voiceover/compose")
  async composeVoiceover(
    @Body() body: { faceImage?: string; image?: string; audio: string; prompt?: string; fps?: number; outputName?: string },
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    markLegacy(res, "/api/videogen/lipsync");
    return this.composeVoiceoverCore(body);
  }

  private async composeVoiceoverCore(body: {
    faceImage?: string;
    image?: string;
    audio: string;
    prompt?: string;
    fps?: number;
    outputName?: string;
  }): Promise<unknown> {
    const lipSync = this.comfy.lipSyncStatus();
    if (!lipSync.ready) throw new ConflictException(lipSync.reason ?? "口型驱动未配置");
    const image = this.resolveMediaPath(String(body?.faceImage ?? body?.image ?? ""));
    const audio = this.resolveMediaPath(String(body?.audio ?? ""));
    if (!image) throw new NotFoundException("faceImage/image 不能为空");
    if (!audio) throw new NotFoundException("audio 不能为空（可先调用 /api/tts/synthesize 生成口播音频）");
    const outDir = path.join(this.storage.uploadDir(), "voiceover");
    this.storage.ensureDir(outDir);
    const name = String(body?.outputName ?? `voiceover-${Date.now()}`).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || `voiceover-${Date.now()}`;
    const output = path.join(outDir, name.endsWith(".mp4") ? name : `${name}.mp4`);
    const result = await this.comfy.generateLipSync({
      image,
      audio,
      prompt: body?.prompt ? String(body.prompt) : undefined,
      fps: body?.fps ? Number(body.fps) : undefined,
      output,
    });
    const dataDir = path.dirname(this.storage.uploadDir());
    const videoPath = result.path;
    const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
    const [videoDurationSec, audioDurationSec, quality] = await Promise.all([
      probeVideoDurationUse(ffprobe, videoPath).catch(() => undefined),
      probeVideoDurationUse(ffprobe, audio).catch(() => undefined),
      this.probeLipSyncQuality(videoPath, audio),
    ]);
    const durationDriftSec =
      typeof videoDurationSec === "number" && typeof audioDurationSec === "number"
        ? Math.round((videoDurationSec - audioDurationSec) * 1000) / 1000
        : undefined;
    const warnings = [...quality.warnings];
    if (typeof durationDriftSec === "number" && Math.abs(durationDriftSec) > 1) {
      warnings.push(`音画时长偏差 ${durationDriftSec}s（>1s），请检查 lipsync 工作流输出时长`);
    }
    return {
      kind: "voiceover-lipsync",
      ...result,
      videoUrl: `/api/files/${path.relative(dataDir, result.path).replace(/\\/g, "/")}`,
      audioInput: String(body.audio),
      imageInput: String(body.faceImage ?? body.image ?? ""),
      videoDurationSec,
      audioDurationSec,
      durationDriftSec,
      freezeRatio: quality.freezeRatio,
      blackRatio: quality.blackRatio,
      mouthMotionScore: quality.mouthMotionScore,
      ...(quality.mouthOpen ? { mouthOpen: quality.mouthOpen } : {}),
      ...(quality.audioSync ? { audioSync: quality.audioSync } : {}),
      warning: warnings[0],
      warnings: warnings.length ? warnings : undefined,
    };
  }

  private async probeLipSyncMouthOpen(videoPath: string): Promise<Record<string, unknown> | null> {
    const candidates = [
      (process.env["MEDIAPIPE_PYTHON"] ?? "").trim(),
      "/Volumes/HD/ComfyUI/.venv/bin/python",
      "python3",
    ].filter((v): v is string => Boolean(v));
    const script = path.join(process.cwd(), "scripts", "mediapipe-mouth-score.py");
    if (!fs.existsSync(script)) return null;
    for (const py of candidates) {
      try {
        const { stdout } = await execFileAsync(py, [script, videoPath], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
        const line = String(stdout || "").trim().split(/\n/).filter(Boolean).pop() ?? "";
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed && (parsed["ok"] === true || parsed["ok"] === false)) return parsed;
      } catch {
        // try next python
      }
    }
    return null;
  }

  private async probeLipSyncQuality(videoPath: string, audioPath?: string): Promise<{ freezeRatio?: number; blackRatio?: number; mouthMotionScore?: number; mouthOpen?: Record<string, unknown>; audioSync?: Record<string, unknown>; warnings: string[] }> {
    const warnings: string[] = [];
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    try {
      const { stderr } = await execFileAsync(ffmpeg, [
        "-v", "info", "-i", videoPath,
        "-vf", "freezedetect=n=0.003:d=0.4,blackdetect=d=0.3:pix_th=0.10",
        "-map", "0:v:0", "-f", "null", "-",
      ], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
      const out = String(stderr || "");
      let freeze = 0;
      let black = 0;
      for (const m of out.matchAll(/freeze_duration:\s*([0-9.]+)/g)) freeze += Number(m[1]) || 0;
      for (const m of out.matchAll(/black_duration:\s*([0-9.]+)/g)) black += Number(m[1]) || 0;
      let duration = 0;
      const dur = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (dur) duration = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
      if (!duration) {
        try { duration = await probeVideoDurationUse(process.env.FFPROBE_PATH || "ffprobe", videoPath); } catch { /* ignore */ }
      }
      const freezeRatio = duration > 0 ? freeze / duration : undefined;
      const blackRatio = duration > 0 ? black / duration : undefined;
      if (typeof freezeRatio === "number" && freezeRatio > 0.2) warnings.push(`静止画面占比 ${(freezeRatio * 100).toFixed(1)}%（>20%）`);
      if (typeof blackRatio === "number" && blackRatio > 0.05) warnings.push(`黑屏占比 ${(blackRatio * 100).toFixed(1)}%（>5%）`);

      // P2-2 lightweight proxy: lower-face-region frame-diff mean (no extra deps).
      // Not SyncNet/MediaPipe; catches frozen talking-head / near-static mouth output.
      let mouthMotionScore: number | undefined;
      try {
        const { stdout } = await execFileAsync(ffmpeg, [
          "-v", "error", "-i", videoPath,
          "-vf", "crop=iw*0.6:ih*0.35:iw*0.2:ih*0.55,tblend=all_mode=difference,signalstats,metadata=print:file=-",
          "-f", "null", "-",
        ], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
        const vals = Array.from(String(stdout || "").matchAll(/lavfi\.signalstats\.YDIF=([0-9.]+)/g))
          .map((m) => Number(m[1]))
          .filter((n) => Number.isFinite(n));
        if (vals.length > 0) {
          mouthMotionScore = vals.reduce((a, b) => a + b, 0) / vals.length;
          if (mouthMotionScore < 0.35) warnings.push(`嘴部区域帧间变化偏低（YDIF均值 ${mouthMotionScore.toFixed(3)}），疑似口型静止/弱驱动（轻量ffmpeg代理，非SyncNet）`);
        }
      } catch {
        /* optional metric */
      }
      // P2-2 optional: MediaPipe mouth-open dynamics (no model download; degrades gracefully).
      let mouthOpen: Record<string, unknown> | undefined;
      try {
        const mo = await this.probeLipSyncMouthOpen(videoPath);
        if (mo && mo["ok"] === true) {
          mouthOpen = mo;
          const range = typeof mo["mouthOpenRatioRange"] === "number" ? (mo["mouthOpenRatioRange"] as number) : undefined;
          const moving = mo["mouthMoving"] === true;
          if (!moving) warnings.push(`MediaPipe 嘴部开合动态偏低（range=${Number(range ?? 0).toFixed(4)}），疑似口型弱/静止（非SyncNet）`);
        } else if (mo && mo["ok"] === false) {
          // unavailable/no-face -> keep silent, ffmpeg proxy is the fallback
          mouthOpen = mo;
        }
      } catch {
        /* optional */
      }
      let audioSync: Record<string, unknown> | undefined;
      if (audioPath) {
        try {
          const score = await this.probeLipSyncAudioSync(videoPath, audioPath);
          if (score) {
            audioSync = score;
            if (score["ok"] !== true) {
              warnings.push("口型—音频同步筛查无有效结果（样本不足或信号变化不足）");
            } else {
              const offsetMs = typeof score["offsetMs"] === "number" ? score["offsetMs"] as number : undefined;
              const confidence = typeof score["confidence"] === "number" ? score["confidence"] as number : 0;
              if (typeof offsetMs === "number" && Math.abs(offsetMs) > 100 && confidence >= 0.35) {
                warnings.push(`口型/音频疑似不同步：视频运动相对音频偏移 ${offsetMs}ms（相关置信度 ${confidence.toFixed(2)}；轻量筛查，非 SyncNet）`);
              }
            }
          } else {
            warnings.push("口型—音频同步筛查未执行（Python、脚本或 ffmpeg 不可用）");
          }
        } catch {
          warnings.push("口型—音频同步筛查失败；其他视频质量检查仍继续");
        }
      }
      return { freezeRatio, blackRatio, mouthMotionScore, ...(mouthOpen ? { mouthOpen } : {}), ...(audioSync ? { audioSync } : {}), warnings };
    } catch (err) {
      warnings.push(`质检跳过（ffmpeg 不可用或超时）: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
      return { warnings };
    }
  }

  private async probeLipSyncAudioSync(videoPath: string, audioPath: string): Promise<Record<string, unknown> | undefined> {
    const candidates = [
      (process.env["LIPSYNC_PYTHON"] ?? "").trim(),
      "/Volumes/HD/ComfyUI/.venv/bin/python",
      "python3",
    ].filter((value): value is string => Boolean(value));
    const script = [
      path.join(process.cwd(), "scripts", "lipsync_sync_score.py"),
      path.resolve(process.cwd(), "..", "scripts", "lipsync_sync_score.py"),
      path.resolve(__dirname, "../../../../scripts/lipsync_sync_score.py"),
    ].find((candidate) => fs.existsSync(candidate));
    if (!script) return undefined;
    for (const py of candidates) {
      try {
        const { stdout } = await execFileAsync(py, [script, videoPath, audioPath], { timeout: 240_000, maxBuffer: 2 * 1024 * 1024 });
        const line = String(stdout || "").trim().split(/\n/).filter(Boolean).pop() ?? "";
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed["ok"] === true || parsed["ok"] === false) return parsed;
      } catch {
        // try next Python runtime
      }
    }
    return undefined;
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
    const job = await this.videogen.get(id);
    if (!job) throw new NotFoundException(`videogen job ${id} not found`);
    if (!job.videoUrl) throw new NotFoundException(`videogen job ${id} has no finished video`);
    const outputPath = path.join(this.storage.jobsDir(), path.basename(job.videoUrl!));
    const evalDir = path.join(this.storage.uploadDir(), `videogen-eval-${id.slice(0, 8)}`);
    const report = await this.evaluator.evaluate(outputPath, job.plan, evalDir);
    await this.videogen.update(id, { eval: report, stage: `质量 ${report.score} 分${report.passed ? " · 通过" : " · 待优化"}` });
    return await this.videogen.get(id);
  }

  @Get("jobs/:id/publish-pack")
  async publishPack(@Param("id") id: string): Promise<unknown> {
    const job = await this.videogen.get(id);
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
      videoUrl: job.publishVideoUrl ?? job.videoUrl,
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
  imports: [LlmModule, RenderModule, StorageModule, RegistryModule],
  controllers: [VideogenController],
  providers: [
    VideogenService,
    ProposalService,
    CinematicAdapter,
    LocalComposeAdapter,
    VideoEvalService,
    ComfyUiService,
    FastmetalService,
    ComfyUiEnvironmentService,
    ComfyUiInstallerService,
    PromptDirectorService,
    PlanAuditService,
    ScriptService,
    LiveService,
    PptService,
    VideoPostprocessService,
    ParallaxMotionService,
    KeyframeAnimationService,
  ],
  exports: [
    VideogenService,
    ProposalService,
    PromptDirectorService,
    PlanAuditService,
    ScriptService,
    LiveService,
    ComfyUiService,
    FastmetalService,
    KeyframeAnimationService,
    ParallaxMotionService,
  ],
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
    private readonly look: LookService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.registry.register(this.cinematic);
    this.registry.register(this.localCompose);
    this.tools.register({
      name: "propose_videogen_plan",
      description: "根据brief生成分镜视频计划",
      parameters: { type: "object", properties: { brief: { type: "string" }, sceneCount: { type: "number" }, aspectRatio: { type: "string" }, styleHint: { type: "string" }, language: { type: "string" }, skills: { type: "array", items: { type: "string" }, description: "要加载的创作技能，默认自动加载资深导演技能" }, keyImages: { type: "array", items: { type: "string" }, description: "用户关键图片（/api/files/... 或绝对路径）" }, keyImageMode: { type: "string", enum: ["auto", "keyframe", "reference", "character", "style"] } }, required: ["brief", "sceneCount"] },
      execute: async (args) => this.proposals.proposePlan({
        brief: String(args.brief ?? ""), sceneCount: Number(args.sceneCount ?? 4),
        aspectRatio: args.aspectRatio as ProposePlanInput["aspectRatio"], styleHint: args.styleHint ? String(args.styleHint) : undefined,
        language: args.language ? String(args.language) : undefined,
        skills: Array.isArray(args.skills) ? (args.skills as ProposePlanInput["skills"]) : undefined,
        keyImages: Array.isArray(args.keyImages) ? args.keyImages.map(String) : undefined,
        keyImageMode: ["keyframe", "reference", "character", "style"].includes(String(args.keyImageMode)) ? (args.keyImageMode as "keyframe" | "reference" | "character" | "style") : undefined,
      }),
    });
    // Restore jobs interrupted by a server restart before registering tools so
    // the adapters above are ready when execute() resolves them.
    await this.scripts.resumeAfterRestart();
    await this.videogen.resumeAfterRestart();
    this.tools.register({
      name: "adapt_article_to_video",
      description: "把用户粘贴的文章改编成短片剧本与分镜计划（自动识别角色、锁定形象、生成可直接渲染的提示词），返回后以卡片展示供用户确认",
      parameters: {
        type: "object",
        properties: {
          article: { type: "string", description: "原文全文" },
          title: { type: "string" },
          targetDurationSec: { type: "number" },
          narrationChars: { type: "number", description: "目标旁白字数（默认 3500；上传 MD 生成通用解说/图文长视频剧本时使用）" },
          speechRatio: { type: "number", description: "说话时间占全片比例（默认 0.88，即说话占 88%）" },
          narrationProfile: { type: "string", description: "旁白风格（默认「通用解说/图文 · 自然节奏 · 说话占 88%」）" },
          sceneCount: { type: "number" },
          aspectRatio: { type: "string" },
          styleHint: { type: "string" },
          language: { type: "string" },
          keyImages: { type: "array", items: { type: "string" }, description: "用户提供的关键图片（/api/files/... URL 或绝对路径），按顺序对应镜头" },
          keyImageMode: { type: "string", enum: ["auto", "keyframe", "reference", "character", "style"], description: "关键图片用法：auto 自动判断，keyframe 逐镜关键帧，reference 通用画面参考，character 数字人/主角形象参考，style 画面风格与精致度参考" },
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
          narrationChars: Number(args.narrationChars) || undefined,
          speechRatio: Number(args.speechRatio) || undefined,
          narrationProfile: args.narrationProfile ? String(args.narrationProfile) : undefined,
          sceneCount: Number(args.sceneCount) || undefined,
          aspectRatio: args.aspectRatio as AdaptArticleArgs["aspectRatio"],
          styleHint: args.styleHint ? String(args.styleHint) : undefined,
          language: args.language ? String(args.language) : undefined,
          skills: Array.isArray(args.skills) ? (args.skills as AdaptArticleArgs["skills"]) : undefined,
          keyImages: Array.isArray(args.keyImages) ? args.keyImages.map(String) : undefined,
          keyImageMode: ["keyframe", "reference", "character", "style"].includes(String(args.keyImageMode)) ? (args.keyImageMode as "keyframe" | "reference" | "character" | "style") : undefined,
        });
        return { script: result.script, plan: result.plan };
      },
    });
    this.tools.register({
      name: "create_videogen_job",
      description: "创建并排队执行视频生成任务",
      parameters: { type: "object", properties: { plan: { type: "object" }, adapterId: { type: "string" } }, required: ["plan"] },
      execute: async (args, ctx) => {
        // Attach the job to the editor project: the studio lists jobs per
        // project, so an unassigned job would vanish from the thread after a
        // refresh even though it was rendered successfully.
        const job = await this.videogen.create(
          args.plan as VideogenPlan,
          args.adapterId ? String(args.adapterId) : undefined,
          ctx.projectId,
        );
        await this.videogen.start(job.id);
        return await this.videogen.get(job.id);
      },
    });
    this.tools.register({
      name: "get_videogen_job",
      description: "查询视频生成任务状态",
      parameters: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
      execute: async (args) => {
        const job = await this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        return job;
      },
    });
    this.tools.register({
      name: "evaluate_videogen_job",
      description: "对已生成的视频启动质量自检（eval）：检查帧率/分辨率/静止感/可观看性并给出评分与改进建议",
      parameters: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
      execute: async (args) => {
        const job = await this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        if (!job.videoUrl) throw new Error("视频尚未生成完成，无法自检");
        const outputPath = path.join(this.storage.jobsDir(), path.basename(job.videoUrl));
        const evalDir = path.join(this.storage.uploadDir(), `videogen-eval-${job.id.slice(0, 8)}`);
        const report = await this.evaluator.evaluate(outputPath, job.plan, evalDir);
        await this.videogen.update(job.id, { eval: report, stage: `质量 ${report.score} 分${report.passed ? " · 通过" : " · 待优化"}` });
        return { jobId: job.id, eval: report };
      },
    });
    this.tools.register({
      name: "look_video",
      description: "对已生成的视频做 Look 预检（联系表 + 白闪/重复帧/长静止/黑帧扫描 + EBU R128 响度报告），返回 sheetUrl、frameTimes、issues、checks 与 loudness",
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "videogen job id（需已有成片）" },
          count: { type: "number", description: "联系表抽帧数，默认 12" },
          times: { type: "array", items: { type: "number" }, description: "指定抽帧时间（秒）" },
        },
        required: ["jobId"],
      },
      execute: async (args) => {
        const job = await this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        if (!job.videoUrl) throw new Error("视频尚未生成完成，无法 Look");
        const outputPath = path.join(this.storage.jobsDir(), path.basename(job.videoUrl));
        const look = await this.look.lookVideo(outputPath, {
          count: Number(args.count) || undefined,
          timesSec: Array.isArray(args.times) ? args.times.map(Number) : undefined,
        });
        return { jobId: job.id, look };
      },
    });
    this.tools.register({
      name: "revise_videogen_plan",
      description: "用户想修改某个已生成的视频成片时调用：按 job id 取原分镜计划，结合用户的修改要求生成修订后的新计划（返回的计划会以卡片展示，用户确认后创建新任务渲染）",
      parameters: { type: "object", properties: { jobId: { type: "string" }, feedback: { type: "string" } }, required: ["jobId", "feedback"] },
      execute: async (args) => {
        const job = await this.videogen.get(String(args.jobId ?? ""));
        if (!job) throw new Error("视频任务不存在");
        const feedback = String(args.feedback ?? "");
        const skills = Array.isArray(args.skills) ? (args.skills as ProposePlanInput["skills"]) : undefined;
        const revised = await this.proposals.revisePlan(job.plan, feedback, skills);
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
