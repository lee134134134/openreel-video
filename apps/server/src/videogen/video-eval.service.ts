import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VideoEvalReport, VideogenPlan } from "@openreel/plugin-sdk";
import { SettingsService } from "../config/settings.module";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { run } from "../render/ffmpeg.utils";
import { hasAudioStreamUse } from "../render/ffmpeg.utils";
import { DEFAULT_LOUDNESS_TARGET, measureLoudness } from "../render/loudness.util";
import {
  LOOK_THRESHOLDS,
  buildContactSheet,
  checkPlanStructure,
  defaultSheetTimes,
  parseBlackIntervals,
  parseFreezeIntervals,
  scanTemporalDefects,
} from "../render/look.service";
import { detectSubtitleConflicts } from "../render/subtitle-layout";

/**
 * Automatic self-check that runs right after a videogen job finishes. It uses
 * ffprobe + ffmpeg's `freezedetect`/`blackdetect` to catch the exact failure
 * mode this feature was built to eliminate — a video that is really a static
 * slideshow — and optionally asks a multimodal LLM to score the sampled frames.
 */
@Injectable()
export class VideoEvalService {
  private readonly logger = new Logger(VideoEvalService.name);

  constructor(
    private readonly settings: SettingsService,
    private readonly llm: OpencodeClient,
  ) {}

  async evaluate(videoPath: string, plan: VideogenPlan, outDir: string): Promise<VideoEvalReport> {
    const ffprobe = this.settings.settings.ffprobePath || "ffprobe";
    const ffmpeg = this.settings.settings.ffmpegPath || "ffmpeg";
    const createdAt = new Date().toISOString();
    const issues: string[] = [];
    const suggestions: string[] = [];

    const probe = await this.probe(ffprobe, videoPath).catch((err) => {
      issues.push(`无法读取视频元数据: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      return null;
    });

    const width = probe?.width ?? 0;
    const height = probe?.height ?? 0;
    const fps = probe?.fps ?? 0;
    const durationSec = probe?.duration ?? 0;
    const frameCount = probe?.frameCount ?? 0;
    const bitrateKbps = probe?.bitrateKbps ?? 0;

    const motion = await this.detectFreezeAndBlack(ffmpeg, videoPath, durationSec).catch(() => ({
      freezeDuration: 0, blackDuration: 0, decodeOk: false,
      freezeIntervals: [] as Array<{ startSec: number; endSec: number }>,
      blackIntervals: [] as Array<{ startSec: number; endSec: number }>,
    }));
    const freezeRatio = durationSec > 0 ? Math.min(1, motion.freezeDuration / durationSec) : 1;
    const blackRatio = durationSec > 0 ? Math.min(1, motion.blackDuration / durationSec) : 1;

    // ---- Scoring (100 total) ----
    // 480p is the normal review-cut canvas; 720p is produced later by upscale.
    const resolutionScore = height >= 1080 ? 20 : height >= 720 ? 18 : height >= 480 ? 16 : height > 0 ? 6 : 0;
    const fpsScore = fps >= 24 ? 15 : fps >= 20 ? 11 : fps >= 15 ? 7 : fps > 0 ? 3 : 0;
    const integrityScore = durationSec > 0 && frameCount > 0 && motion.decodeOk ? 15 : durationSec > 0 ? 8 : 0;
    // Cinematic shots must move: camera motion is the product promise, so a
    // long frozen stretch is a defect rather than a stability signal.
    const motionScore = Math.round(40 * Math.max(0, 1 - freezeRatio / 0.5));
    const clarityScore = blackRatio < 0.02 ? 10 : blackRatio < 0.1 ? 6 : 0;
    const score = Math.round(resolutionScore + fpsScore + integrityScore + motionScore + clarityScore);

    if (height > 0 && height < 480) {
      issues.push(`审片成片分辨率低于 480p（${width}x${height}）`);
      suggestions.push("请检查渲染尺寸；审核通过的 480p 审片版可再转 720p 发布版");
    }
    if (fps > 0 && fps < 24) {
      issues.push(`帧率偏低（${fps.toFixed(1)} fps）`);
      suggestions.push("把帧率设为 24 fps 的电影标准帧率");
    }
    if (freezeRatio > 0.5) {
      issues.push(`画面几乎静止（静止占比 ${(freezeRatio * 100).toFixed(0)}%），缺少电影运镜`);
      suggestions.push("确认镜头 motion 不是 static，并检查写实画面是否按运镜参数生成");
    }
    if (blackRatio >= 0.1) {
      issues.push(`黑屏/空白画面占比 ${(blackRatio * 100).toFixed(0)}%`);
      suggestions.push("检查画面是否生成失败或存在占位帧，确认图像模型与电影引擎可用");
    }
    if (!motion.decodeOk) {
      issues.push("存在部分无法解码的画面帧");
    }
    if (bitrateKbps > 0 && bitrateKbps < 600 && durationSec > 2) {
      issues.push(`码率偏低（${bitrateKbps.toFixed(0)} kbps），可能出现块状模糊`);
    }
    const plannedDuration = (plan.scenes ?? []).reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0);
    const durationDrift = plannedDuration > 0 ? Math.abs(durationSec - plannedDuration) / plannedDuration : 0;
    const checks: NonNullable<VideoEvalReport["checks"]> = [
      { name: "duration_match", passed: durationDrift <= 0.2, detail: `planned=${plannedDuration.toFixed(1)}s actual=${durationSec.toFixed(1)}s drift=${(durationDrift * 100).toFixed(0)}%` },
      { name: "has_scenes", passed: (plan.scenes?.length ?? 0) > 0, detail: `scenes=${plan.scenes?.length ?? 0}` },
      { name: "narration_present", passed: (plan.scenes ?? []).every((s) => String(s.narration ?? "").trim().length > 0), detail: "每镜头旁白非空" },
    ];
    if (durationDrift > 0.35) {
      issues.push(`成片时长与计划偏差较大（计划 ${plannedDuration.toFixed(1)}s / 实际 ${durationSec.toFixed(1)}s）`);
      suggestions.push("按 TTS 实测时长回写镜头 duration，或拆分过长旁白");
    }
    // Subtitle layout: bottom-center, safe area, at most two short lines.
    if (width > 0 && height > 0) {
      const subtitleIssues = (plan.scenes ?? []).flatMap((scene, index) => {
        const text = String(scene.subtitle ?? scene.narration ?? "").trim();
        return detectSubtitleConflicts({ text, width, height }).map(
          (conflict) => `第 ${index + 1} 镜字幕：${conflict.message}`,
        );
      });
      if (subtitleIssues.length) {
        issues.push(...subtitleIssues.slice(0, 3));
        suggestions.push("精简字幕文案或拆分长句：保持下方居中、最多两行");
        checks.push({ name: "subtitle_layout", passed: false, detail: subtitleIssues.slice(0, 3).join("；") });
      } else {
        checks.push({ name: "subtitle_layout", passed: true, detail: "字幕均在安全区且不超过两行" });
      }
    }
    if (!issues.length) suggestions.push("画面运动、清晰度与音画结构均达标，可直接交付");

    // EBU R128 loudness check (post-render). Silent videos skip this check.
    const loudnessTarget = DEFAULT_LOUDNESS_TARGET;
    let loudness: VideoEvalReport["loudness"];
    if (await hasAudioStreamUse(ffprobe, videoPath).catch(() => false)) {
      const measured = await measureLoudness(videoPath, { ffmpegPath: ffmpeg, target: loudnessTarget }).catch(() => null);
      if (measured) {
        const withinTarget =
          Math.abs(measured.integratedLufs - loudnessTarget.targetLufs) <= 3 &&
          measured.truePeakDb <= -0.5;
        loudness = {
          ...measured,
          targetLufs: loudnessTarget.targetLufs,
          withinTarget,
        };
        checks.push({
          name: "loudness",
          passed: withinTarget,
          detail: `integrated=${measured.integratedLufs.toFixed(1)} LUFS truePeak=${measured.truePeakDb.toFixed(1)} dBTP target=${loudnessTarget.targetLufs} LUFS`,
        });
        if (Math.abs(measured.integratedLufs - loudnessTarget.targetLufs) > 3) {
          issues.push(
            `响度偏离目标（${measured.integratedLufs.toFixed(1)} LUFS，目标 ${loudnessTarget.targetLufs} LUFS；建议增益 ${measured.suggestedGainDb >= 0 ? "+" : ""}${measured.suggestedGainDb.toFixed(1)} dB）`,
          );
          suggestions.push("开启响度标准化（-14 LUFS / -1 dBTP）重新导出，或在 render 请求传 loudness 预设");
        }
        if (measured.truePeakDb > -0.5) {
          issues.push(`真峰值过高（${measured.truePeakDb.toFixed(1)} dBTP），存在削波风险`);
          suggestions.push("用 loudnorm 限幅到 -1 dBTP 后再发布");
        }
      }
    }

    // ---- Look scans (shared with POST /api/render/look) ----
    // White flash + duplicate frame temporal scans, long-still intervals from
    // the freeze detection above, plan structural validation and a contact
    // sheet the review UI can display.
    const lookIssues: NonNullable<VideoEvalReport["look"]>["issues"] = [];
    const stills = motion.freezeIntervals.filter(
      (interval) => interval.endSec - interval.startSec >= LOOK_THRESHOLDS.stillMinSec,
    );
    for (const still of stills) {
      lookIssues.push({
        code: "long-still",
        severity: "warning",
        message: `检测到长时间静止 ${still.startSec.toFixed(1)}s–${still.endSec.toFixed(1)}s（≥${LOOK_THRESHOLDS.stillMinSec}s 画面冻结）`,
        startSec: still.startSec,
        endSec: still.endSec,
      });
    }
    const structureIssues = checkPlanStructure(plan);
    checks.push({
      name: "plan_structure",
      passed: structureIssues.length === 0,
      detail: structureIssues.length ? structureIssues.slice(0, 3).map((issue) => issue.message).join("；") : "分镜结构完整",
    });
    const lookTimes = defaultSheetTimes(durationSec, 12);
    let temporalChecks: Array<{ name: string; passed: boolean; detail?: string }> = [];
    try {
      const temporal = await scanTemporalDefects(videoPath, { ffmpegPath: ffmpeg, timeoutSec: 180 });
      lookIssues.push(...temporal.issues);
      temporalChecks = temporal.checks;
    } catch (err) {
      this.logger.warn(`look temporal scan skipped: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
    }
    let sheetPath: string | undefined;
    if (lookTimes.length) {
      try {
        sheetPath = await buildContactSheet(ffmpeg, videoPath, lookTimes, path.join(outDir, "look"), lookTimes.length === 1);
      } catch (err) {
        this.logger.warn(`look contact sheet skipped: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
        sheetPath = undefined;
      }
    }
    let sheetUrl: string | undefined;
    const dataDir = this.settings.settings.dataDir;
    if (sheetPath && dataDir) {
      const relative = path.relative(dataDir, sheetPath).split(path.sep).join("/");
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
        sheetUrl = `/api/files/${relative}`;
      }
    }
    const lookChecks: Array<{ name: string; passed: boolean; detail?: string }> = [
      {
        name: "no_long_still",
        passed: stills.length === 0,
        detail: stills.length ? `stills=${stills.length}` : `no still ≥ ${LOOK_THRESHOLDS.stillMinSec}s`,
      },
      ...temporalChecks,
    ];
    for (const issue of lookIssues) {
      if (!issues.includes(issue.message)) issues.push(issue.message);
    }
    checks.push(...lookChecks);
    if (lookIssues.some((issue) => issue.code === "white-flash" || issue.code === "duplicate-frames" || issue.code === "long-still")) {
      suggestions.push("按 Look 报告定位白闪/重复帧/长静止时间段，调整运镜或重新生成对应镜头");
    }
    const look: NonNullable<VideoEvalReport["look"]> = {
      ...(sheetPath ? { sheetPath } : {}),
      ...(sheetUrl ? { sheetUrl } : {}),
      frameTimes: lookTimes.map((time) => Math.round(time * 100) / 100),
      issues: lookIssues,
      checks: lookChecks,
    };

    const grade: VideoEvalReport["grade"] = score >= 85 ? "excellent" : score >= 70 ? "good" : score >= 55 ? "fair" : "poor";
    const report: VideoEvalReport = {
      score,
      passed: score >= 70 && blackRatio < 0.15,
      grade,
      metrics: { width, height, fps, durationSec, frameCount, bitrateKbps, freezeRatio, blackRatio, motionScore },
      issues,
      suggestions,
      checks,
      ...(loudness ? { loudness } : {}),
      look,
      createdAt,
    };

    const vision = await this.visionReview(videoPath, plan, durationSec, outDir, ffmpeg).catch((err) => {
      this.logger.warn(`vision eval skipped: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      return undefined;
    });
    if (vision) {
      report.vision = vision;
      // Low vision scores raise real problems that ffprobe cannot see.
      if (vision.dynamism < 60) {
        report.issues.push(`视觉复评：动态感不足（${vision.dynamism}/100）`);
        report.suggestions.push("按视觉复评意见加强主体的连续动作与镜头运动");
      }
      if (vision.watchability < 60) {
        report.issues.push(`视觉复评：可观看性不足（${vision.watchability}/100）`);
      }
      const visionAvg = Math.round((vision.visualQuality + vision.watchability + vision.dynamism + vision.sync) / 4);
      report.score = Math.round(report.score * 0.7 + visionAvg * 0.3);
      report.grade = report.score >= 85 ? "excellent" : report.score >= 70 ? "good" : report.score >= 55 ? "fair" : "poor";
      report.passed = report.passed && visionAvg >= 60;
    }
    return report;
  }

  private async probe(ffprobe: string, videoPath: string): Promise<{
    width: number; height: number; fps: number; duration: number; frameCount: number; bitrateKbps: number;
  }> {
    const result = await run([
      "-v", "error", "-show_streams", "-show_format", "-of", "json", videoPath,
    ], { command: ffprobe, timeoutSec: 30 });
    if (result.code !== 0) throw new Error(result.stderr.slice(-400));
    const json = JSON.parse(result.stdout || "{}") as {
      streams?: Array<Record<string, unknown>>;
      format?: Record<string, unknown>;
    };
    const stream = (json.streams ?? []).find((item) => item.codec_type === "video") ?? json.streams?.[0];
    if (!stream) throw new Error("ffprobe 未找到视频流");
    const fraction = (value: unknown): number => {
      const text = String(value ?? "");
      const [a, b] = text.split("/").map(Number);
      return b ? a / b : a || 0;
    };
    const toNumber = (value: unknown): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const duration = toNumber(json.format?.duration) || toNumber(stream.duration);
    const bitrate = toNumber(json.format?.bit_rate) || toNumber(stream.bit_rate);
    return {
      width: toNumber(stream.width),
      height: toNumber(stream.height),
      fps: fraction(stream.avg_frame_rate) || fraction(stream.r_frame_rate),
      duration,
      frameCount: toNumber(stream.nb_frames),
      bitrateKbps: bitrate / 1000,
    };
  }

  private async detectFreezeAndBlack(ffmpeg: string, videoPath: string, durationSec: number): Promise<{
    freezeDuration: number;
    blackDuration: number;
    decodeOk: boolean;
    freezeIntervals: Array<{ startSec: number; endSec: number }>;
    blackIntervals: Array<{ startSec: number; endSec: number }>;
  }> {
    const result = await run([
      "-hide_banner", "-nostats", "-i", videoPath,
      "-vf", "freezedetect=n=0.003:d=0.4,blackdetect=d=0.3:pix_th=0.10",
      "-an", "-f", "null", "-",
    ], { command: ffmpeg, timeoutSec: 180 });

    // Shared interval parsers (also used by look.service) close EOF-open spans
    // against the probed duration so a fully frozen video is caught.
    const freezeIntervals = parseFreezeIntervals(result.stderr, durationSec);
    const blackIntervals = parseBlackIntervals(result.stderr, durationSec);
    const total = (intervals: Array<{ startSec: number; endSec: number }>): number =>
      intervals.reduce((sum, interval) => sum + Math.max(0, interval.endSec - interval.startSec), 0);

    return {
      freezeDuration: total(freezeIntervals),
      blackDuration: total(blackIntervals),
      decodeOk: !/error while decoding|invalid data|corrupt/i.test(result.stderr),
      freezeIntervals,
      blackIntervals,
    };
  }

  private async visionReview(
    videoPath: string,
    plan: VideogenPlan,
    durationSec: number,
    outDir: string,
    ffmpeg: string,
  ): Promise<VideoEvalReport["vision"] | undefined> {
    if (process.env.VIDEO_EVAL_VISION === "0" || !hasOpencodeCredentials(this.llm)) return undefined;
    fs.mkdirSync(outDir, { recursive: true });
    const times = [0.2, 0.5, 0.8].map((fraction) => Math.max(0, Math.min(durationSec - 0.1, durationSec * fraction)));
    const parts: Array<{ type: "text"; text: string } | { type: "image_url"; imageUrl: string }> = [{
      type: "text",
      text: [
        "你是一名资深视频审片。下面是从一条自动生成的视频中抽取的 3 帧（按时间顺序）。",
        `视频标题：${plan.options?.title ?? ""}；时长 ${durationSec.toFixed(1)} 秒。`,
        "请评估：visualQuality（画面清晰度/构图/真实感/是否像实拍电影）、watchability（可观看性）、dynamism（运镜与运动的成立度，过静应低分）、sync（画面与旁白主题的契合度），以及 notes（一句话改进建议）。禁止把幻灯片、卡通、图示当作合格画面。",
        "只输出严格 JSON：{visualQuality,watchability,dynamism,sync,overall,notes}，分值 0-100 整数。不要 Markdown。",
      ].join("\n"),
    }];
    for (const [index, time] of times.entries()) {
      const framePath = path.join(outDir, `eval-frame-${index}.png`);
      await run([
        "-y", "-ss", time.toFixed(3), "-i", videoPath, "-frames:v", "1", "-update", "1", framePath,
      ], { command: ffmpeg, timeoutSec: 30 });
      if (!fs.existsSync(framePath)) continue;
      const base64 = fs.readFileSync(framePath).toString("base64");
      parts.push({ type: "image_url", imageUrl: `data:image/png;base64,${base64}` });
      fs.rmSync(framePath, { force: true });
    }
    if (parts.length < 2) return undefined;
    const result = await this.llm.complete({
      model: process.env.VIDEO_EVAL_VISION_MODEL || "",
      messages: [{ role: "user", content: parts }],
      maxTokens: 500,
      temperature: 0,
    });
    const match = /\{[\s\S]*\}/.exec(result.content ?? "");
    if (!match) throw new Error("视觉复评未返回 JSON");
    const json = JSON.parse(match[0]) as Record<string, unknown>;
    const num = (value: unknown): number => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    const visualQuality = num(json.visualQuality);
    const watchability = num(json.watchability);
    const dynamism = num(json.dynamism);
    const sync = num(json.sync);
    return {
      visualQuality, watchability, dynamism, sync,
      overall: num(json.overall) || Math.round((visualQuality + watchability + dynamism + sync) / 4),
      notes: String(json.notes ?? "").slice(0, 300),
    };
  }
}
