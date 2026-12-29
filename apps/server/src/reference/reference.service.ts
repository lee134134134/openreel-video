import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { DatabaseService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { resolveWorkflowSkillPrompt } from "../llm/workflow-skills";
import { VideogenService } from "../videogen/videogen.service";
import { PromptDirectorService } from "../videogen/prompt-director.service";
import { PlanAuditService } from "../videogen/plan-audit.service";
import { probeVideoDurationUse, run } from "../render/ffmpeg.utils";
import { transcribeAudioWithLocalAsr } from "../tts/tts-verify";
import {
  buildDeterministicAnalysis,
  buildDeterministicRemixPlan,
  computeRemixFidelity,
  normalizeAnalysisPayload,
  normalizeRemixPlan,
  parseReferenceJson,
  type AnalyzeReferenceInput,
  type ReferenceAnalysis,
  type ReferenceAnalysisPayload,
  type RemixFidelityReport,
  type RemixInput,
} from "./reference.types";

interface ReferenceRow {
  id?: string;
  title?: string;
  source_kind?: string;
  source_ref?: string | null;
  duration_sec?: number | null;
  summary?: string;
  tags?: string;
  payload?: string;
  created_at?: string;
  updated_at?: string;
}

/** 爆款复刻库：拆解爆款参考片/文案 → 结构化节奏骨架入库 → 可检索 → 复刻新分镜。 */
@Injectable()
export class ReferenceService {
  private readonly logger = new Logger(ReferenceService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly client: OpencodeClient,
    private readonly videogen: VideogenService,
    private readonly settings: SettingsService,
    private readonly director: PromptDirectorService,
    private readonly planAudit: PlanAuditService,
  ) {}

  async list(query?: string, projectId?: string): Promise<ReferenceAnalysis[]> {
    const q = String(query ?? "").trim();
    const rows = q
      ? await this.db.query<ReferenceRow>(
          `SELECT * FROM reference_analyses
           WHERE title ILIKE ? OR summary ILIKE ? OR tags ILIKE ?
           ORDER BY created_at DESC${projectId ? "" : " LIMIT 100"}`,
          [`%${q}%`, `%${q}%`, `%${q}%`],
        )
      : await this.db.query<ReferenceRow>(
          `SELECT * FROM reference_analyses ORDER BY created_at DESC${projectId ? "" : " LIMIT 100"}`,
        );
    const analyses = rows.map((row) => this.toAnalysis(row));
    const normalizedProjectId = String(projectId ?? "").trim();
    return normalizedProjectId
      ? analyses.filter((analysis) => !analysis.projectId || analysis.projectId === normalizedProjectId)
      : analyses;
  }

  async get(id: string): Promise<ReferenceAnalysis | null> {
    const row = await this.db.get<ReferenceRow>("SELECT * FROM reference_analyses WHERE id = ?", [id]);
    return row ? this.toAnalysis(row) : null;
  }

  async remove(id: string, projectId?: string): Promise<boolean> {
    const analysis = await this.get(id);
    if (!analysis || (projectId && analysis.projectId && analysis.projectId !== String(projectId).trim())) return false;
    const result = await this.db.run("DELETE FROM reference_analyses WHERE id = ?", [id]);
    return Number(result.changes) > 0;
  }

  /** 拆解参考片/文案并把节奏骨架强制写入 SQLite。 */
  async analyze(input: AnalyzeReferenceInput): Promise<ReferenceAnalysis> {
    const text = String(input.text ?? "").trim();
    const videoPath = String(input.videoPath ?? "").trim();
    if (!text && !videoPath) throw new Error("需要提供 text 或 videoPath");

    let durationSec: number | undefined;
    let cuts: number[] = [];
    let resolvedVideo: string | undefined;
    let transcript: string | undefined;
    let transcriptSegments: Array<{ startSec: number; endSec: number; text: string }> | undefined;
    let keyframePaths: string[] | undefined;
    let contactSheetPath: string | undefined;
    const id = crypto.randomUUID();
    if (videoPath) {
      resolvedVideo = this.resolvePath(videoPath);
      if (!fs.existsSync(resolvedVideo)) throw new NotFoundException(`参考视频不存在: ${videoPath}`);
      durationSec = await this.probeDuration(resolvedVideo).catch(() => undefined);
      cuts = await this.detectCuts(resolvedVideo).catch(() => []);
      // P1-5: best-effort audio transcript (local ASR). Non-fatal when unavailable.
      try {
        const asr = await this.extractVideoTranscript(resolvedVideo);
        if (asr?.transcript) {
          transcript = asr.transcript;
          transcriptSegments = asr.segments;
        }
      } catch (err) {
        this.logger.warn(`参考视频转写失败（已跳过）: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      }
      // P1-5: best-effort keyframes/contact sheet for visual review.
      try {
        const frames = await this.extractKeyframes(resolvedVideo, id, durationSec, cuts);
        keyframePaths = frames.keyframePaths.length ? frames.keyframePaths : undefined;
        contactSheetPath = frames.contactSheetPath;
      } catch (err) {
        this.logger.warn(`参考视频抽帧失败（已跳过）: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      }
    }

    const effectiveText = text || transcript || "";
    const title = String(input.title ?? "").trim()
      || (videoPath ? path.basename(videoPath) : effectiveText.split(/\r?\n/).find((line) => line.trim())?.slice(0, 80))
      || "未命名参考";

    let payload: ReferenceAnalysisPayload;
    const fallback = (): ReferenceAnalysisPayload => {
      const deterministic = buildDeterministicAnalysis({ title, text: effectiveText, durationSec, cuts });
      return {
        ...deterministic,
        tags: this.mergeTags(deterministic.tags, input.tags),
        ...(transcript ? { transcript } : {}),
        ...(transcriptSegments?.length ? { transcriptSegments } : {}),
        ...(keyframePaths?.length ? { keyframePaths } : {}),
        ...(contactSheetPath ? { contactSheetPath } : {}),
      };
    };

    if (!hasOpencodeCredentials(this.client)) {
      payload = fallback();
    } else {
      try {
        const skillPrompt = resolveWorkflowSkillPrompt({
          workflow: "remix",
          skills: input.skills,
          text: `${title}\n${text}`,
        });
        const result = await this.client.complete({
          model: "",
          maxTokens: 4000,
          reasoningEffort: "low",
          messages: [
            {
              role: "system",
              content:
                "你是资深爆款短视频拆解与复刻分析师（参考 GitHub 热门开源爆款拆解项目的拆解维度），擅长拆解爆款短片的分镜节奏、运镜、声音与留存设计。只输出严格 JSON，不要 Markdown。" +
                "结构为 {title,summary,hook,pacing:'fast'|'medium'|'slow',rhythm:[{startSec,durationSec,role:'hook'|'setup'|'build'|'turn'|'payoff'|'cta',beat,camera,tension:0..1}],cameraMoves:[{atSec,move,purpose}],retentionTricks:[string],replicationFormula:string,tags:[string]}。" +
                "拆解维度：开头 3 秒钩子类型（问题/冲突/结果/反常识）、叙事结构、镜头时长与切点节奏、画面主体与运镜、字幕/配音/音效与音乐情绪、留存设计（悬念/反转/信息密度/互动引导）、结尾 CTA、可复刻公式所需素材。" +
                "要求：rhythm 覆盖全片且时间连续，每拍写清画面/信息变化、运镜与声音提示，tension 随节奏递进，replicationFormula 用一句话写出可复刻模板，全部用中文。" +
                (skillPrompt ? `\n\n已加载 AI FDE Hub 技能（必须遵守）：\n${skillPrompt}` : ""),
            },
            { role: "user", content: JSON.stringify({ title, text: effectiveText || undefined, durationSec, cuts, transcript: transcript || undefined, transcriptSegments: transcriptSegments?.slice(0, 120) }) },
          ],
        });
        payload = normalizeAnalysisPayload(parseReferenceJson(result.content), title);
        payload = {
          ...payload,
          tags: this.mergeTags(payload.tags, input.tags),
          ...(transcript ? { transcript, hook: payload.hook || transcriptSegments?.find((s) => s.startSec < 3.2)?.text?.slice(0, 120) || payload.hook } : {}),
          ...(transcriptSegments?.length ? { transcriptSegments } : {}),
          ...(keyframePaths?.length ? { keyframePaths } : {}),
          ...(contactSheetPath ? { contactSheetPath } : {}),
        };
      } catch (err) {
        this.logger.warn(`爆款复刻拆解 LLM 失败，使用确定性拆解: ${String((err as Error)?.message ?? err)}`);
        payload = fallback();
      }
    }
    const projectId = String(input.projectId ?? "").trim();
    if (projectId) payload = { ...payload, projectId };

    const now = this.db.now();
    await this.db.run(
      `INSERT INTO reference_analyses
         (id, title, source_kind, source_ref, duration_sec, summary, tags, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        payload.title,
        videoPath ? "video" : "text",
        resolvedVideo ?? (text ? text.slice(0, 200) : null),
        durationSec ?? null,
        payload.summary,
        JSON.stringify(payload.tags),
        JSON.stringify(payload),
        now,
        now,
      ],
    );
    return (await this.get(id))!;
  }

  /** 保留参考节奏骨架，把台词与画面替换为新主题，产出可渲染的新计划。 */
  async remixPlan(input: RemixInput): Promise<VideogenPlan & { fidelity?: RemixFidelityReport }> {
    const analysis = await this.get(String(input.analysisId ?? ""));
    if (!analysis) throw new NotFoundException(`爆款复刻记录不存在: ${input.analysisId}`);
    const projectId = String(input.projectId ?? "").trim();
    if (projectId && analysis.projectId && analysis.projectId !== projectId) {
      throw new NotFoundException(`爆款复刻记录不属于当前项目: ${input.analysisId}`);
    }
    const topic = String(input.topic ?? "").trim();
    if (!topic) throw new Error("topic 不能为空");
    const remix: RemixInput = { ...input, topic };

    let plan: VideogenPlan;
    if (!hasOpencodeCredentials(this.client)) {
      plan = buildDeterministicRemixPlan(analysis, remix);
    } else {
      try {
        const skillPrompt = resolveWorkflowSkillPrompt({
          workflow: "remix",
          skills: input.skills,
          text: topic,
        });
        const result = await this.client.complete({
          model: "",
          maxTokens: 5000,
          reasoningEffort: "low",
          messages: [
            {
              role: "system",
              content:
                "你是短片导演。基于参考片的节奏骨架复刻一支新主题短片，只输出严格 JSON 的 VideogenPlan：{options:{title,aspectRatio,fps,resolution,language},scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo:true}],continuityBible,estimatedDurationSec}。保留参考节奏的拍数与相对时长、情绪递进与运镜意图；台词和画面全部换成新主题；visualPrompt 必须是可实拍的写实场景（地点、主体、光线、景别），motion 只能是 zoom-in/zoom-out/pan-left/pan-right/pan-up/pan-down/dynamic；每个场景 1-60 秒。" +
                (skillPrompt ? `\n\n已加载 AI FDE Hub 技能（必须遵守）：\n${skillPrompt}` : ""),
            },
            {
              role: "user",
              content: JSON.stringify({
                topic,
                title: input.title,
                sceneCount: input.sceneCount,
                aspectRatio: input.aspectRatio,
                reference: {
                  pacing: analysis.pacing,
                  hook: analysis.hook,
                  summary: analysis.summary,
                  rhythm: analysis.rhythm,
                  cameraMoves: analysis.cameraMoves,
                  retentionTricks: analysis.retentionTricks,
                },
              }),
            },
          ],
        });
        plan = normalizeRemixPlan(parseReferenceJson(result.content), {
          topic,
          title: input.title,
          aspectRatio: input.aspectRatio,
        });
      } catch (err) {
        this.logger.warn(`复刻 LLM 失败，使用确定性模板: ${String((err as Error)?.message ?? err)}`);
        plan = buildDeterministicRemixPlan(analysis, remix);
      }
    }

    // P0-4: normalize through PromptDirector so remix shots get promptPack/seed/continuity.
    try {
      plan = await this.director.direct(plan, { skills: input.skills, text: topic });
    } catch (err) {
      this.logger.warn(`复刻 PromptDirector 规范化失败，保留原计划: ${String((err as Error)?.message ?? err)}`);
    }

    const fidelity = computeRemixFidelity(analysis, plan);
    let audit: unknown = undefined;
    try {
      audit = await this.planAudit.audit(plan, { semantic: false });
    } catch (err) {
      this.logger.warn(`复刻分镜 Pre-flight 审核失败（已跳过）: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
    }
    return Object.assign(plan, { fidelity, ...(audit ? { audit } : {}) });
  }

  /** 复刻并直接创建/排队渲染任务。 */
  async remixJob(input: RemixInput): Promise<{ plan: VideogenPlan; job: unknown }> {
    const plan = await this.remixPlan(input);
    const projectId = String(input.projectId ?? "").trim() || undefined;
    const job = await this.videogen.create(plan, undefined, projectId);
    this.videogen.start(job.id);
    return { plan, job: await this.videogen.get(job.id) };
  }

  private mergeTags(base: string[], extra?: string[]): string[] {
    const merged = [...base, ...(Array.isArray(extra) ? extra : [])]
      .map((tag) => String(tag).trim())
      .filter(Boolean);
    return [...new Set(merged)].slice(0, 12);
  }

  private resolvePath(value: string): string {
    const raw = String(value ?? "").trim();
    if (raw.startsWith("/api/files/")) return path.join(this.settings.settings.dataDir, raw.slice("/api/files/".length));
    if (raw.startsWith("uploads/") || raw.startsWith("jobs/")) return path.join(this.settings.settings.dataDir, raw);
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }

  /** P1-5: best-effort local ASR transcript from reference video audio. */
  private async extractVideoTranscript(videoPath: string): Promise<{ transcript: string; segments?: Array<{ startSec: number; endSec: number; text: string }> } | null> {
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    const dir = fs.mkdtempSync(path.join(this.settings.settings.dataDir, ".ref-asr-"));
    const wav = path.join(dir, "audio.wav");
    try {
      const extracted = await run(
        ["-y", "-hide_banner", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav],
        { command: ffmpeg, timeoutSec: 120 },
      );
      if (extracted.code !== 0 || !fs.existsSync(wav)) return null;
      const asr = await transcribeAudioWithLocalAsr(wav, { timestamps: true });
      if (!asr?.transcript?.trim()) return null;
      return {
        transcript: asr.transcript.trim(),
        segments: (asr.segments ?? []).map((s) => ({ startSec: s.startSec, endSec: s.endSec, text: s.text })).filter((s) => s.text),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** P1-5: extract keyframes at cut midpoints and build a simple contact sheet. */
  private async extractKeyframes(
    videoPath: string,
    analysisId: string,
    durationSec: number | undefined,
    cuts: number[],
  ): Promise<{ keyframePaths: string[]; contactSheetPath?: string }> {
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    const dir = path.join(this.settings.settings.dataDir, "uploads", "reference", analysisId);
    fs.mkdirSync(dir, { recursive: true });
    const total = Math.max(1, durationSec ?? cuts[cuts.length - 1] ?? 8);
    const boundaries = cuts.length >= 2 ? cuts.slice(0, 12) : Array.from({ length: Math.min(6, Math.ceil(total / 3)) }, (_, i) => (total * i) / Math.max(1, Math.min(6, Math.ceil(total / 3))));
    const points: number[] = [];
    for (let i = 0; i < boundaries.length; i++) {
      const start = Math.max(0, boundaries[i] ?? 0);
      const end = Math.max(start + 0.2, boundaries[i + 1] ?? total);
      points.push(Math.min(total - 0.05, start + (end - start) / 2));
      if (points.length >= 12) break;
    }
    if (!points.length) points.push(Math.min(total * 0.5, total - 0.05));
    const keyframePaths: string[] = [];
    for (let i = 0; i < points.length; i++) {
      const out = path.join(dir, `kf-${String(i + 1).padStart(2, "0")}.jpg`);
      const res = await run(
        ["-y", "-hide_banner", "-ss", points[i].toFixed(3), "-i", videoPath, "-frames:v", "1", "-q:v", "3", out],
        { command: ffmpeg, timeoutSec: 30 },
      );
      if (res.code === 0 && fs.existsSync(out)) keyframePaths.push(out);
    }
    let contactSheetPath: string | undefined;
    if (keyframePaths.length >= 2) {
      const sheet = path.join(dir, "contact-sheet.jpg");
      const cols = Math.min(4, keyframePaths.length);
      // scale each to 480 wide then tile
      const inputs = keyframePaths.flatMap((p) => ["-i", p]);
      const filter = `tile=${cols}x${Math.ceil(keyframePaths.length / cols)}:padding=6:margin=6,scale=1920:-2`;
      const res = await run(
        ["-y", "-hide_banner", ...inputs, "-filter_complex", filter, "-frames:v", "1", "-q:v", "3", sheet],
        { command: ffmpeg, timeoutSec: 60 },
      );
      if (res.code === 0 && fs.existsSync(sheet)) contactSheetPath = sheet;
    } else if (keyframePaths.length === 1) {
      contactSheetPath = keyframePaths[0];
    }
    return { keyframePaths, contactSheetPath };
  }

  private probeDuration(videoPath: string): Promise<number> {
    return probeVideoDurationUse(this.settings.settings.ffprobePath || "ffprobe", videoPath);
  }

  /** ffmpeg scene detection: cut timestamps in seconds. Best effort, capped. */
  private async detectCuts(videoPath: string): Promise<number[]> {
    const result = await run(
      ["-hide_banner", "-i", videoPath, "-filter:v", "select='gt(scene,0.3)',showinfo", "-f", "null", "-"],
      { command: this.settings.settings.ffmpegPath || "ffmpeg", timeoutSec: 120 },
    );
    return [...result.stderr.matchAll(/pts_time:([0-9.]+)/g)]
      .map((match) => Number(match[1]))
      .filter((t) => Number.isFinite(t))
      .slice(0, 40);
  }

  private toAnalysis(row: ReferenceRow): ReferenceAnalysis {
    const payload = JSON.parse(String(row.payload ?? "{}")) as ReferenceAnalysisPayload;
    return {
      ...payload,
      projectId: typeof payload.projectId === "string" ? payload.projectId : undefined,
      id: String(row.id ?? ""),
      title: String(row.title ?? payload.title ?? ""),
      summary: String(row.summary ?? payload.summary ?? ""),
      tags: this.safeTags(row.tags, payload.tags),
      sourceKind: row.source_kind === "video" ? "video" : "text",
      sourceRef: row.source_ref ?? undefined,
      durationSec: row.duration_sec === null || row.duration_sec === undefined ? undefined : Number(row.duration_sec),
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  private safeTags(raw: string | undefined, fallback?: string[]): string[] {
    try {
      const parsed = JSON.parse(String(raw ?? "[]")) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : (fallback ?? []);
    } catch {
      return fallback ?? [];
    }
  }
}
