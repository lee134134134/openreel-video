import { Injectable } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenPlan, VideogenJobDTO, VideogenPlanOptions, VideogenScenePlan, VideogenClip, VideoEvalReport } from "@openreel/plugin-sdk";
import { SqliteService } from "../database/database.module";
import { VideogenRegistry, TtsRegistry } from "../registry/registry.module";
import { StorageService } from "../storage/storage.service";
import { SettingsService } from "../config/settings.module";
import { RenderService } from "../render/render.service";
import { selectPreferredTts } from "../tts/adapter-context";
import { hasVideoStreamUse, probeVideoDurationUse } from "../render/ffmpeg.utils";
import { VideoEvalService } from "./video-eval.service";
import { isLocalOnly } from "./local-mode";
import { readImageGenConfig } from "./image-generation.client";
import { ComfyUiService } from "./comfyui/service";
import { extractLastUsableFrame, isBlackMedia } from "./media-quality";

export function dimsFor(ratio: VideogenPlanOptions["aspectRatio"], res: number): { width: number; height: number } {
  const base = res;
  switch (ratio) {
    case "16:9": return { width: Math.round((base * 16) / 9 / 2) * 2, height: base };
    case "9:16": return { width: base, height: Math.round((base * 16) / 9 / 2) * 2 };
    case "1:1": return { width: base, height: base };
    case "4:5": return { width: base, height: Math.round((base * 5) / 4 / 2) * 2 };
  }
}

/** How many times a sleep/network-interrupted video job resumes by itself. */
const MAX_VIDEO_AUTO_RESUME = Math.max(0, Number(process.env.VIDEOGEN_MAX_AUTO_RESUME ?? 3) || 0);

function isTransientVideogenError(message: string): boolean {
  return /超时|timeout|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|连接中断|网络|服务不可达|restart|重启|terminated|killed/i.test(
    message,
  );
}

@Injectable()
export class VideogenService {
  private readonly active = new Set<string>();

  constructor(
    private readonly sqlite: SqliteService,
    private readonly registry: VideogenRegistry,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
    private readonly render: RenderService,
    private readonly ttsRegistry: TtsRegistry,
    private readonly evaluator: VideoEvalService,
  ) {}

  create(plan: VideogenPlan, adapterId?: string, projectId?: string): VideogenJobDTO {
    const id = crypto.randomUUID();
    const now = this.sqlite.now();
    this.sqlite.get().prepare(
      "INSERT INTO videogen_jobs (id, state, progress, stage, error, plan, adapter_id, project_id, duration_sec, video_path, created_at, updated_at) VALUES (?, 'draft', 0, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?)",
    ).run(id, JSON.stringify(this.normalizePlan(plan)), this.resolveAdapterId(adapterId), projectId ?? null, now, now);
    return this.get(id)!;
  }

  /**
   * Pick an adapter that can actually produce output in the current environment.
   * "cinematic" can always produce a real MP4: real AI stills when ComfyUI/IMAGE_*
   * is configured, otherwise a text-relevant local card animated with camera motion.
   * "local-compose" remains available as an explicit fallback (slide-deck style).
   */
  private resolveAdapterId(requested?: string): string {
    const id = requested?.trim() || "auto";
    if (id && id !== "auto") return id;
    return "cinematic";
  }

  /** Agent-authored plans can be structurally incomplete; fill safe defaults
   * here so a partial plan renders instead of poisoning the whole UI. */
  private normalizePlan(plan: VideogenPlan): VideogenPlan {
    const source = (plan ?? {}) as Partial<VideogenPlan>;
    const options = { ...(source.options ?? {}) } as Partial<VideogenPlanOptions>;
    options.title = String(options.title ?? "").trim() || "未命名视频";
    // Landscape is the default for all generated videos; only an explicit
    // plan option may request portrait/square.
    options.aspectRatio = options.aspectRatio ?? "16:9";
    options.fps = options.fps ?? 24;
    // VIDEOGEN_RESOLUTION pins the render resolution (e.g. 720 on CPU-only
    // ComfyUI); without it the plan's choice wins (720 when absent).
    const forced = Number(process.env.VIDEOGEN_RESOLUTION);
    options.resolution = [720, 1080, 2160].includes(forced)
      ? (forced as VideogenPlanOptions["resolution"])
      : options.resolution ?? 720;
    const rawScenes = Array.isArray(source.scenes) ? source.scenes : [];
    const scenes = rawScenes.slice(0, 12).map((scene, index) => {
      const item = (scene ?? {}) as Partial<VideogenScenePlan>;
      const beats = Array.isArray(item.beats)
        ? item.beats.map((beat) => String(beat ?? "").trim()).filter(Boolean).slice(0, 4)
        : [];
      const durationSec = Number.isFinite(item.durationSec) && Number(item.durationSec) > 0
        ? Math.min(12, Math.max(2, Number(item.durationSec)))
        : 3;
      return {
        ...item,
        index: Number.isFinite(item.index) ? Number(item.index) : index,
        narration: String(item.narration ?? item.subtitle ?? "").trim() || " ",
        subtitle: item.subtitle ?? item.narration ?? item.narration,
        durationSec,
        visualPrompt: item.visualPrompt ?? item.narration ?? options.title,
        beats: beats.length > 1 ? beats : undefined,
      } as VideogenScenePlan;
    });
    return {
      options: options as VideogenPlanOptions,
      continuityBible: String(source.continuityBible ?? "").trim() || undefined,
      characters: Array.isArray(source.characters) ? source.characters : undefined,
      scenes,
      estimatedDurationSec:
        Number(source.estimatedDurationSec) > 0
          ? Number(source.estimatedDurationSec)
          : scenes.reduce((sum, scene) => sum + scene.durationSec, 0),
    } as VideogenPlan;
  }

  start(id: string): void {
    if (this.active.has(id)) return;
    this.update(id, { state: "queued", stage: "等待执行", progress: 0, error: "" });
    void this.execute(id).catch((err) => {
      this.update(id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
  }

  retry(id: string): VideogenJobDTO {
    const job = this.get(id);
    if (!job) throw new Error(`videogen job not found: ${id}`);
    if (this.active.has(id)) return job;
    this.sqlite.get().prepare("UPDATE videogen_jobs SET attempts = 0 WHERE id = ?").run(id);
    this.update(id, { state: "queued", stage: "重新排队", progress: 0, error: "" });
    void this.execute(id).catch((err) => {
      this.update(id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
    return this.get(id)!;
  }

  update(
    id: string,
    patch: Partial<{ state: string; progress: number; stage: string; error: string; durationSec: number; videoPath: string; adapterId: string; warnings: string[]; eval: VideoEvalReport; sceneStatus: Array<{ index: number; state: "pending" | "running" | "done" | "failed" | "locked"; message?: string }> }>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.progress !== undefined) { sets.push("progress = ?"); values.push(patch.progress); }
    if (patch.stage !== undefined) { sets.push("stage = ?"); values.push(patch.stage); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.durationSec !== undefined) { sets.push("duration_sec = ?"); values.push(patch.durationSec); }
    if (patch.videoPath !== undefined) { sets.push("video_path = ?"); values.push(patch.videoPath); }
    if (patch.adapterId !== undefined) { sets.push("adapter_id = ?"); values.push(patch.adapterId); }
    if (patch.warnings !== undefined) { sets.push("warnings = ?"); values.push(JSON.stringify(patch.warnings)); }
    if (patch.eval !== undefined) { sets.push("eval_json = ?"); values.push(JSON.stringify(patch.eval)); }
    if (patch.sceneStatus !== undefined) { sets.push("scene_status_json = ?"); values.push(JSON.stringify(patch.sceneStatus)); }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    values.push(this.sqlite.now(), id);
    this.sqlite.get().prepare(`UPDATE videogen_jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  get(id: string): VideogenJobDTO | undefined {
    const row = this.sqlite.get().prepare("SELECT * FROM videogen_jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const videoPath = row.video_path ? String(row.video_path).replace(/^\/+/, "") : undefined;
    return {
      id: String(row.id),
      state: String(row.state) as VideogenJobDTO["state"],
      progress: Number(row.progress),
      stage: row.stage ? String(row.stage) : undefined,
      error: row.error ? String(row.error) : undefined,
      plan: JSON.parse(String(row.plan)) as VideogenPlan,
      adapterId: row.adapter_id ? String(row.adapter_id) : undefined,
      projectId: row.project_id ? String(row.project_id) : undefined,
      durationSec: row.duration_sec === null ? undefined : Number(row.duration_sec),
      warnings: row.warnings ? (JSON.parse(String(row.warnings)) as string[]) : undefined,
      eval: row.eval_json ? (JSON.parse(String(row.eval_json)) as VideoEvalReport) : undefined,
      sceneStatus: row.scene_status_json ? (JSON.parse(String(row.scene_status_json)) as VideogenJobDTO["sceneStatus"]) : undefined,
      videoUrl: videoPath ? `/api/files/${videoPath}` : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  list(projectId?: string): VideogenJobDTO[] {
    const query = projectId
      ? "SELECT id FROM videogen_jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 100"
      : "SELECT id FROM videogen_jobs ORDER BY created_at DESC LIMIT 100";
    const rows = this.sqlite.get().prepare(query).all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    return rows.map((row) => this.get(String(row.id))!).filter(Boolean);
  }

  /** Jobs left queued/running by a previous server process (crash or restart). */
  listRecoverable(): VideogenJobDTO[] {
    const rows = this.sqlite.get()
      .prepare("SELECT id FROM videogen_jobs WHERE state IN ('queued', 'running') ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.get(String(row.id))!).filter(Boolean);
  }

  /**
   * Put jobs that were still queued/running when the process exited back into
   * the queue so the UI keeps showing them as 进行中 instead of a stuck task.
   * execute() reuses the per-scene checkpoint, so finished shots are not redone.
   */
  resumeAfterRestart(): void {
    for (const job of this.listRecoverable()) {
      if (this.active.has(job.id)) continue;
      this.update(job.id, { state: "queued", stage: "服务重启后继续执行", error: "" });
      void this.execute(job.id).catch((err) => {
        this.update(job.id, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
      });
    }
  }

  updateScene(jobId: string, sceneIndex: number, patch: Partial<VideogenScenePlan>): VideogenJobDTO {
    const job = this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    const scenes = job.plan.scenes.map((scene, i) => (i === sceneIndex ? { ...scene, ...patch, index: scene.index ?? i } : scene));
    if (!scenes[sceneIndex]) throw new Error(`scene not found: ${sceneIndex}`);
    const plan = { ...job.plan, scenes, estimatedDurationSec: scenes.reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0) };
    this.sqlite.get().prepare("UPDATE videogen_jobs SET plan = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(plan), this.sqlite.now(), jobId);
    return this.get(jobId)!;
  }

  regenerateScene(jobId: string, sceneIndex: number, patch?: Partial<VideogenScenePlan>): VideogenJobDTO {
    const job = this.get(jobId);
    if (!job) throw new Error(`videogen job not found: ${jobId}`);
    if (this.active.has(jobId)) throw new Error("任务正在执行中，请稍后再重生成单镜头");
    if (patch && Object.keys(patch).length > 0) this.updateScene(jobId, sceneIndex, { ...patch, locked: false });
    // Invalidate cached clip for that scene so execute() regenerates it.
    const outDir = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`);
    const checkpointPath = path.join(outDir, "clips.json");
    if (fs.existsSync(checkpointPath)) {
      try {
        const checkpoint = JSON.parse(fs.readFileSync(checkpointPath, "utf-8")) as Record<string, unknown>;
        const scene = this.get(jobId)?.plan.scenes[sceneIndex];
        const key = String(scene?.index ?? sceneIndex);
        delete checkpoint[key];
        fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint));
      } catch { /* ignore */ }
    }
    this.update(jobId, { state: "queued", stage: `重新生成第 ${sceneIndex + 1} 个镜头`, progress: 0, error: "" });
    void this.execute(jobId).catch((err) => {
      this.update(jobId, { state: "failed", stage: "失败", error: String((err as Error)?.message ?? err) });
    });
    return this.get(jobId)!;
  }

  async execute(jobId: string): Promise<VideogenJobDTO | undefined> {
    const initial = this.get(jobId);
    if (!initial) throw new Error(`videogen job not found: ${jobId}`);
    if (this.active.has(jobId) || initial.state === "done") return initial;
    this.active.add(jobId);
    const attemptRow = this.sqlite.get()
      .prepare("SELECT attempts FROM videogen_jobs WHERE id = ?")
      .get(jobId) as { attempts?: number } | undefined;
    const attempt = Number(attemptRow?.attempts ?? 0) + 1;
    this.sqlite.get().prepare("UPDATE videogen_jobs SET attempts = ? WHERE id = ?").run(attempt, jobId);
    let sceneStatus: Array<{ index: number; state: "pending" | "running" | "done" | "failed" | "locked"; message?: string }> = [];
    try {
      const adapter = this.registry.resolve(initial.adapterId);
      const preview = initial.plan.options.qualityMode === "preview";
      const dims = dimsFor(initial.plan.options.aspectRatio, preview ? (Math.min(720, initial.plan.options.resolution) as 720 | 1080 | 2160) : initial.plan.options.resolution);
      const fps = (preview ? 24 : initial.plan.options.fps) as 24 | 30 | 60;
      const outDir = path.join(this.storage.uploadDir(), `videogen-${jobId.slice(0, 8)}`);
      this.storage.ensureDir(outDir);
      const hasComfy = new ComfyUiService().isEnabled();
      const hasImageApi = !isLocalOnly() && Boolean(readImageGenConfig());
      const fallbackWarnings: string[] = [];
      if (adapter.id === "local-compose" && !hasComfy && !hasImageApi) {
        fallbackWarnings.push("未检测到 ComfyUI/图像模型，已自动使用本地幻灯片模式生成成片（可配置 IMAGE_BASE_URL 或 ComfyUI 解锁 AI 电影画面）。");
      }
      sceneStatus = (initial.plan.scenes || []).map((scene, i) => ({ index: i, state: (scene.locked ? "locked" : "pending") as "pending" | "running" | "done" | "failed" | "locked" }));
      this.update(jobId, { state: "running", progress: 0.01, stage: "锁定角色形象与场景", error: "", warnings: fallbackWarnings.length ? fallbackWarnings : undefined, sceneStatus });
      const clips: VideogenClip[] = [];
      const count = initial.plan.scenes.length;
      // Resolve user-supplied key images ("/api/files/...", "uploads/...") to
      // absolute paths once, so every adapter can use them verbatim.
      await this.resolveSceneReferences(initial.plan, outDir);
      const preparation = adapter.prepare
        ? await adapter.prepare(initial.plan, { outDir, width: dims.width, height: dims.height, fps: fps })
        : undefined;
      let chainedFirstFrame: string | undefined;
      if (preparation?.warnings?.length) {
        this.update(jobId, { warnings: preparation.warnings });
      }
      const checkpointPath = path.join(outDir, "clips.json");
      const checkpoint: Record<string, VideogenClip> = fs.existsSync(checkpointPath)
        ? JSON.parse(fs.readFileSync(checkpointPath, "utf-8")) as Record<string, VideogenClip>
        : {};
      for (let index = 0; index < count; index += 1) {
        const scene = initial.plan.scenes[index];
        const key = String(scene.index ?? index);
        const cached = checkpoint[key];
        if (cached?.mediaPath && await this.usableCheckpointClip(cached)) {
          clips.push(cached);
          chainedFirstFrame = await this.lastFrame(cached, outDir, index);
          sceneStatus[index] = { index, state: scene.locked ? "locked" : "done", message: "reused" };
          this.update(jobId, { stage: `复用第 ${index + 1}/${count} 个镜头`, progress: ((index + 1) / count) * 0.5, sceneStatus: [...sceneStatus] });
          continue;
        }
        sceneStatus[index] = { index, state: "running" };
        this.update(jobId, { stage: `第 ${index + 1}/${count} 个电影镜头与配音`, progress: (index / count) * 0.5, sceneStatus: [...sceneStatus] });
        const clip = await adapter.generateScene(scene, {
          outDir,
          width: dims.width,
          height: dims.height,
          fps,
          voiceId: initial.plan.options.ttsVoiceId ?? initial.plan.options.avatar?.voiceId ?? "default",
          continuity: initial.plan.continuityBible,
          previousVisualPrompt: index > 0 ? initial.plan.scenes[index - 1]?.visualPrompt : undefined,
          characterAnchors: preparation?.characterAnchors,
          chainedFirstFrame,
        });
        clips.push(clip);
        // 回写实测时长（TTS/视频探测结果），用于音画对齐与后续重排
        if (Number.isFinite(clip.durationSec) && clip.durationSec > 0) {
          initial.plan.scenes[index] = { ...initial.plan.scenes[index], durationSec: Number(clip.durationSec.toFixed(2)) };
        }
        chainedFirstFrame = await this.lastFrame(clip, outDir, index);
        checkpoint[key] = clip;
        fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint));
        sceneStatus[index] = { index, state: "done" };
        this.update(jobId, { progress: ((index + 1) / count) * 0.5, sceneStatus: [...sceneStatus] });
      }
      this.update(jobId, { stage: "合成电影成片", progress: 0.5 });
      const audioTracks = await this.resolveBgmTracks(initial.plan.options, outDir);
      const render = this.render.create("videogen-compose", {
        videogenJobId: jobId,
        clips: clips.map((clip, index) => ({
          path: clip.mediaPath,
          audioPath: clip.audioPath,
          subtitle: clip.subtitle,
          durationSec: clip.durationSec,
          motion: initial.plan.scenes[index]?.motion,
          frames: clip.frames,
          still: typeof clip.kind_meta?.still === "string" ? clip.kind_meta.still : undefined,
          loop: clip.kind_meta?.loop === true,
        })),
        width: dims.width,
        height: dims.height,
        fps,
        renderPlan: dims,
        outputFormat: "mp4",
        audioTracks,
      });
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const row = this.render.get(render.id);
        if (!row) throw new Error(`合成任务丢失: ${render.id}`);
        if (row.state === "failed" || row.state === "cancelled") throw new Error(row.error || "FFmpeg 合成失败");
        this.update(jobId, { stage: "合成电影成片", progress: Math.min(0.98, 0.5 + row.progress * 0.48) });
        if (row.state === "done") {
          if (!row.outputUrl) throw new Error("合成完成但缺少输出地址");
          const filename = path.basename(row.outputUrl);
          const outputPath = path.join(this.storage.jobsDir(), filename);
          const durationSec = await probeVideoDurationUse(this.settings.settings.ffprobePath || "ffprobe", outputPath);
          const warnings: string[] = [...fallbackWarnings, ...(preparation?.warnings ?? [])];
          for (const clip of clips) {
            for (const list of [clip.kind_meta?.imageWarnings, clip.kind_meta?.warnings]) {
              if (!Array.isArray(list)) continue;
              for (const item of list) {
                if (typeof item === "string" && item && !warnings.includes(item)) warnings.push(item);
              }
            }
          }
          if (clips.some((clip) => clip.placeholder)) {
            warnings.push("部分场景未使用电影级画面（电影引擎未配置图像模型或生成失败）");
          }
          if (clips.length > 1 && !clips.some((clip) => clip.kind_meta?.engine === "comfyui-flf2v")) {
            warnings.push("未启用首尾帧视频模型：镜头间以分镜图保证连续性；配置 ComfyUI FLF2V 工作流可实现末帧接首帧无缝衔接");
          }
          const tts = selectPreferredTts(this.ttsRegistry.list());
          if (tts.id === "mock") {
            warnings.push("未配置语音合成服务，旁白为离线测试音（mock TTS）");
          }

          // ---- Automatic post-generation quality self-check ----
          this.update(jobId, { stage: "质量自检 · eval", progress: 0.99 });
          let evalReport: VideoEvalReport | undefined;
          try {
            evalReport = await this.evaluator.evaluate(outputPath, initial.plan, outDir);
          } catch (err) {
            warnings.push(`质量自检失败: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
          }
          if (evalReport && !evalReport.passed) {
            warnings.push(`质量自检未通过（${evalReport.score} 分）：${evalReport.issues[0] ?? "画面质量不足"}`);
          }
          const stage = evalReport
            ? `完成 · 质量 ${evalReport.score} 分${evalReport.passed ? " · 通过" : " · 待优化"}`
            : warnings.length ? `完成 · ${warnings.length} 项降级提示` : "完成";
          // 持久化回写后的计划（实测时长）与总时长
          initial.plan.estimatedDurationSec = initial.plan.scenes.reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0);
          this.sqlite.get().prepare("UPDATE videogen_jobs SET plan = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(initial.plan), this.sqlite.now(), jobId);
          this.update(jobId, {
            state: "done",
            progress: 1,
            stage,
            durationSec,
            videoPath: `jobs/${filename}`,
            warnings,
            eval: evalReport,
            sceneStatus: [...sceneStatus],
            error: "",
          });
          break;
        }
      }
      return this.get(jobId);
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      const job = this.get(jobId);
      const ss = (job?.sceneStatus ?? []).map((s) => s.state === "running" ? { ...s, state: "failed" as const, message: msg.slice(0, 200) } : s);
      if (isTransientVideogenError(msg) && attempt < MAX_VIDEO_AUTO_RESUME) {
        // Sleep/wake or a child-process blip: keep the job queued so a timer
        // (or resumeAfterRestart after a crash) continues from clips.json.
        const delay = Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
        this.update(jobId, {
          state: "queued",
          stage: `中断，${Math.round(delay / 1000)} 秒后自动续跑（${attempt}/${MAX_VIDEO_AUTO_RESUME}）`,
          error: msg,
          sceneStatus: ss,
        });
        setTimeout(() => {
          if (this.get(jobId)?.state === "queued") this.start(jobId);
        }, delay);
      } else {
        this.update(jobId, { state: "failed", stage: "失败", error: msg, sceneStatus: ss });
      }
      return this.get(jobId);
    } finally {
      this.active.delete(jobId);
    }
  }

  /**
   * A cached clip is only reusable when it really contains a decodable video
   * stream. ffmpeg can exit 0 while writing a streamless MP4 (for example when
   * the still used for frame interpolation was a JPEG mislabeled as .png), and
   * such a file poisons the final concat with "matches no streams".
   */
  private async usableCheckpointClip(clip: VideogenClip): Promise<boolean> {
    const mediaPath = clip.mediaPath;
    if (!mediaPath || !fs.existsSync(mediaPath)) return false;
    if (fs.statSync(mediaPath).size === 0) return false;
    if (clip.kind !== "video") return true;
    return hasVideoStreamUse(this.settings.settings.ffprobePath || "ffprobe", mediaPath);
  }

  /**
   * Grab the final frame of a finished clip. Feeding it to the next shot as
   * `chainedFirstFrame` is what makes consecutive clips join without a cut.
   * Never returns a black frame: a fade-to-black tail would otherwise turn the
   * next shot black as well. Cached clips reuse the deterministic filename.
   */
  private async lastFrame(
    clip: VideogenClip,
    outDir: string,
    index: number,
  ): Promise<string | undefined> {
    const ffmpeg = this.settings.settings.ffmpegPath;
    const existing = clip.kind_meta?.lastFrame;
    if (typeof existing === "string" && fs.existsSync(existing) && !(await isBlackMedia(ffmpeg, existing))) {
      return existing;
    }
    if (!clip.mediaPath || !fs.existsSync(clip.mediaPath)) return undefined;
    if (clip.kind !== "video") {
      return (await isBlackMedia(ffmpeg, clip.mediaPath)) ? undefined : clip.mediaPath;
    }
    const frame = path.join(outDir, `clip-${index}-last.png`);
    if (fs.existsSync(frame) && !(await isBlackMedia(ffmpeg, frame))) return frame;
    return extractLastUsableFrame({ ffmpeg, clipPath: clip.mediaPath, output: frame });
  }

  /**
   * Resolve scene-level key image references to absolute local paths. The plan
   * may arrive from the UI/agent with "/api/files/...", "uploads/..." or an
   * http(s) URL; adapters only know how to read local files.
   */
  private async resolveSceneReferences(plan: VideogenPlan, outDir: string): Promise<void> {
    for (const [index, scene] of (plan.scenes ?? []).entries()) {
      for (const key of ["referenceImage", "mediaAssetRef"] as const) {
        const ref = String(scene[key] ?? "").trim();
        if (!ref) continue;
        try {
          const resolved = await this.resolveMediaRef(ref, outDir, `scene-${index}-${key}`);
          if (resolved) scene[key] = resolved;
        } catch { /* keep the original; the adapter reports it as unusable */ }
      }
      const shotRef = String(scene.shotSpec?.referenceImage ?? "").trim();
      if (shotRef && scene.shotSpec) {
        try {
          const resolved = await this.resolveMediaRef(shotRef, outDir, `scene-${index}-shot-ref`);
          if (resolved) scene.shotSpec.referenceImage = resolved;
        } catch { /* ignore */ }
      }
    }
  }

  /** Resolve plan BGM into render audioTracks. Supports data-file refs, absolute paths, and http(s) URLs. */
  private async resolveBgmTracks(
    options: VideogenPlan["options"],
    outDir: string,
  ): Promise<Array<{ fileRef: string; volume: number; delaySec: number; loop: boolean; role: "bgm" }>> {
    const ref = String(options.bgmRef ?? "").trim();
    if (!ref) return [];
    const volume = Math.max(0, Math.min(1, Number(options.bgmVolume ?? 0.18) || 0.18));
    try {
      // Support mood names (calm/uplifting/cinematic) as royalty-free procedural BGM.
      const moods = new Set(["calm","uplifting","cinematic"]);
      let fileRef: string | undefined;
      if (moods.has(ref)) {
        const { resolveBgm } = await import("./bgm-assets");
        fileRef = await resolveBgm(ref, outDir, 120);
      } else {
        fileRef = (await this.resolveMediaRef(ref, outDir, "bgm")) ?? undefined;
      }
      if (!fileRef) return [];
      return [{ fileRef, volume, delaySec: 0, loop: true, role: "bgm" }];
    } catch {
      return [];
    }
  }

  private async resolveMediaRef(ref: string, outDir: string, basename: string): Promise<string | null> {
    if (/^https?:\/\//i.test(ref)) {
      if (isLocalOnly()) throw new Error("纯本地模式禁止下载远程 BGM");
      const res = await fetch(ref, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`BGM 下载失败: ${res.status}`);
      const ext = path.extname(new URL(ref).pathname) || ".mp3";
      const dest = path.join(outDir, `${basename}${ext}`);
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      return dest;
    }
    if (ref.startsWith("/api/files/")) {
      const rel = ref.replace(/^\/api\/files\//, "");
      return this.storage.resolveDataFile(rel) ?? this.storage.resolveDataFile(`uploads/${rel}`);
    }
    if (path.isAbsolute(ref) && fs.existsSync(ref)) return ref;
    return this.storage.resolveDataFile(ref) ?? this.storage.resolveDataFile(`uploads/${ref}`) ?? (fs.existsSync(ref) ? ref : null);
  }
}
