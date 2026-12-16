import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { SqliteService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { VideogenService } from "../videogen/videogen.service";
import { probeVideoDurationUse, run } from "../render/ffmpeg.utils";
import {
  buildDeterministicAnalysis,
  buildDeterministicRemixPlan,
  normalizeAnalysisPayload,
  normalizeRemixPlan,
  parseReferenceJson,
  type AnalyzeReferenceInput,
  type ReferenceAnalysis,
  type ReferenceAnalysisPayload,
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

/** 参考拆解库：分析参考片/文案 → 结构化入库 → 可检索 → 复刻出新分镜。 */
@Injectable()
export class ReferenceService {
  private readonly logger = new Logger(ReferenceService.name);

  constructor(
    private readonly sqlite: SqliteService,
    private readonly client: OpencodeClient,
    private readonly videogen: VideogenService,
    private readonly settings: SettingsService,
  ) {}

  list(query?: string): ReferenceAnalysis[] {
    const q = String(query ?? "").trim();
    const rows = q
      ? (this.sqlite
          .get()
          .prepare(
            `SELECT * FROM reference_analyses
             WHERE title LIKE ? OR summary LIKE ? OR tags LIKE ?
             ORDER BY created_at DESC LIMIT 100`,
          )
          .all(`%${q}%`, `%${q}%`, `%${q}%`) as ReferenceRow[])
      : (this.sqlite
          .get()
          .prepare("SELECT * FROM reference_analyses ORDER BY created_at DESC LIMIT 100")
          .all() as ReferenceRow[]);
    return rows.map((row) => this.toAnalysis(row));
  }

  get(id: string): ReferenceAnalysis | null {
    const row = this.sqlite.get().prepare("SELECT * FROM reference_analyses WHERE id = ?").get(id) as ReferenceRow | undefined;
    return row ? this.toAnalysis(row) : null;
  }

  remove(id: string): boolean {
    const result = this.sqlite.get().prepare("DELETE FROM reference_analyses WHERE id = ?").run(id);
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
    if (videoPath) {
      resolvedVideo = this.resolvePath(videoPath);
      if (!fs.existsSync(resolvedVideo)) throw new NotFoundException(`参考视频不存在: ${videoPath}`);
      durationSec = await this.probeDuration(resolvedVideo).catch(() => undefined);
      cuts = await this.detectCuts(resolvedVideo).catch(() => []);
    }

    const title = String(input.title ?? "").trim()
      || (videoPath ? path.basename(videoPath) : text.split(/\r?\n/).find((line) => line.trim())?.slice(0, 80))
      || "未命名参考";

    let payload: ReferenceAnalysisPayload;
    const fallback = (): ReferenceAnalysisPayload => {
      const deterministic = buildDeterministicAnalysis({ title, text, durationSec, cuts });
      return { ...deterministic, tags: this.mergeTags(deterministic.tags, input.tags) };
    };

    if (!hasOpencodeCredentials(this.client)) {
      payload = fallback();
    } else {
      try {
        const result = await this.client.complete({
          model: "",
          maxTokens: 4000,
          reasoningEffort: "low",
          messages: [
            {
              role: "system",
              content:
                "你是资深短视频参考拆解分析师，擅长拆解爆款短片的分镜节奏、卡片运镜与留存手法。只输出严格 JSON，不要 Markdown。结构为 {title,summary,hook,pacing:'fast'|'medium'|'slow',rhythm:[{startSec,durationSec,role:'hook'|'setup'|'build'|'turn'|'payoff'|'cta',beat,camera,tension:0..1}],cameraMoves:[{atSec,move,purpose}],retentionTricks:[string],tags:[string]}。要求：rhythm 覆盖全片且时间连续，每拍写清画面/信息变化与运镜，tension 随节奏递进，全部用中文。",
            },
            { role: "user", content: JSON.stringify({ title, text: text || undefined, durationSec, cuts }) },
          ],
        });
        payload = normalizeAnalysisPayload(parseReferenceJson(result.content), title);
        payload = { ...payload, tags: this.mergeTags(payload.tags, input.tags) };
      } catch (err) {
        this.logger.warn(`参考拆解 LLM 失败，使用确定性拆解: ${String((err as Error)?.message ?? err)}`);
        payload = fallback();
      }
    }

    const id = crypto.randomUUID();
    const now = this.sqlite.now();
    this.sqlite
      .get()
      .prepare(
        `INSERT INTO reference_analyses
           (id, title, source_kind, source_ref, duration_sec, summary, tags, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return this.get(id)!;
  }

  /** 保留参考节奏骨架，把台词与画面替换为新主题，产出可渲染的新计划。 */
  async remixPlan(input: RemixInput): Promise<VideogenPlan> {
    const analysis = this.get(String(input.analysisId ?? ""));
    if (!analysis) throw new NotFoundException(`参考拆解记录不存在: ${input.analysisId}`);
    const topic = String(input.topic ?? "").trim();
    if (!topic) throw new Error("topic 不能为空");
    const remix: RemixInput = { ...input, topic };

    if (!hasOpencodeCredentials(this.client)) return buildDeterministicRemixPlan(analysis, remix);
    try {
      const result = await this.client.complete({
        model: "",
        maxTokens: 5000,
        reasoningEffort: "low",
        messages: [
          {
            role: "system",
            content:
              "你是短片导演。基于参考片的节奏骨架复刻一支新主题短片，只输出严格 JSON 的 VideogenPlan：{options:{title,aspectRatio,fps,resolution,language},scenes:[{index,narration,subtitle,durationSec,visualPrompt,motion,motionDescription,beats,requiresVideo:true}],continuityBible,estimatedDurationSec}。保留参考节奏的拍数与相对时长、情绪递进与运镜意图；台词和画面全部换成新主题；visualPrompt 必须是可实拍的写实场景（地点、主体、光线、景别），motion 只能是 zoom-in/zoom-out/pan-left/pan-right/pan-up/pan-down/dynamic；每个场景 1-60 秒。",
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
      return normalizeRemixPlan(parseReferenceJson(result.content), {
        topic,
        title: input.title,
        aspectRatio: input.aspectRatio,
      });
    } catch (err) {
      this.logger.warn(`复刻 LLM 失败，使用确定性模板: ${String((err as Error)?.message ?? err)}`);
      return buildDeterministicRemixPlan(analysis, remix);
    }
  }

  /** 复刻并直接创建/排队渲染任务。 */
  async remixJob(input: RemixInput): Promise<{ plan: VideogenPlan; job: unknown }> {
    const plan = await this.remixPlan(input);
    const job = this.videogen.create(plan);
    this.videogen.start(job.id);
    return { plan, job: this.videogen.get(job.id) };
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
