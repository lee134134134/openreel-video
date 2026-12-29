import { afterAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import type { SettingsService } from "../config/settings.module";
import type { OpencodeClient } from "../llm/opencode.client";
import { run } from "../render/ffmpeg.utils";
import { VideoEvalService } from "./video-eval.service";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videogen-eval-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const plan: VideogenPlan = {
  options: { title: "测试", aspectRatio: "16:9", fps: 30, resolution: 720 },
  scenes: [],
  estimatedDurationSec: 2,
};

function service(): VideoEvalService {
  const settings = { settings: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } } as unknown as SettingsService;
  const llm = { complete: async () => ({ content: "" }) } as unknown as OpencodeClient;
  return new VideoEvalService(settings, llm);
}

async function makeVideo(name: string, source: string): Promise<string> {
  const output = path.join(dir, name);
  const result = await run([
    "-y", "-f", "lavfi", "-i", source, "-t", "2", "-r", "30",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", output,
  ], { command: "ffmpeg", timeoutSec: 30 });
  expect(result.code, result.stderr.slice(-400)).toBe(0);
  return output;
}

describe("video quality self-check", () => {
  it("passes a moving 480p review export with resolution/fps/freeze/black metrics (V4)", async () => {
    process.env.VIDEO_EVAL_VISION = "0";
    const moving480 = await makeVideo("moving-480.mp4", "testsrc2=s=854x480");
    const reviewPlan: VideogenPlan = {
      ...plan,
      options: { ...plan.options, resolution: 480 },
    };

    const report = await service().evaluate(moving480, reviewPlan, dir);

    expect(report.metrics.width).toBe(854);
    expect(report.metrics.height).toBe(480);
    expect(report.metrics.fps).toBeGreaterThanOrEqual(29);
    expect(report.metrics.freezeRatio).toBeLessThan(0.2);
    expect(report.metrics.blackRatio).toBeLessThan(0.1);
    expect(report.passed).toBe(true);
  }, 30_000);

  it("rewards cinematic motion and flags a frozen shot", async () => {
    process.env.VIDEO_EVAL_VISION = "0";
    const still = await makeVideo("still.mp4", "color=c=blue:s=640x360");
    // testsrc2 keeps changing every frame, so freezedetect should report ~0.
    const moving = await makeVideo("moving.mp4", "testsrc2=s=640x360");

    const stillReport = await service().evaluate(still, plan, dir);
    const movingReport = await service().evaluate(moving, plan, dir);

    expect(stillReport.metrics.width).toBe(640);
    expect(stillReport.metrics.height).toBe(360);
    expect(stillReport.metrics.fps).toBeGreaterThanOrEqual(29);
    expect(stillReport.metrics.freezeRatio).toBeGreaterThan(0.5);
    expect(stillReport.passed).toBe(false);
    expect(stillReport.issues.join(" ")).toMatch(/几乎静止|缺少电影运镜/);

    expect(movingReport.metrics.freezeRatio).toBeLessThan(stillReport.metrics.freezeRatio);
    expect(movingReport.issues.join(" ")).not.toMatch(/几乎静止|缺少电影运镜/);
    expect(movingReport.score).toBeGreaterThan(stillReport.score);
  }, 30_000);

  it("merges Look scan results (white flash, contact sheet) into the eval report", async () => {
    process.env.VIDEO_EVAL_VISION = "0";
    const flash = path.join(dir, "flash-eval.mp4");
    const result = await run([
      "-y",
      "-f", "lavfi", "-i", "color=c=0x334455:s=640x360:r=30:d=1",
      "-f", "lavfi", "-i", "color=white:s=640x360:r=30:d=0.5",
      "-f", "lavfi", "-i", "color=c=0x334455:s=640x360:r=30:d=1",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", flash,
    ], { command: "ffmpeg", timeoutSec: 30 });
    expect(result.code, result.stderr.slice(-400)).toBe(0);

    const report = await service().evaluate(flash, plan, path.join(dir, "flash-out"));
    expect(report.look).toBeTruthy();
    expect(report.look?.issues.map((issue) => issue.code)).toContain("white-flash");
    expect(report.look?.checks.find((check) => check.name === "no_white_flash")?.passed).toBe(false);
    expect(report.look?.frameTimes).toHaveLength(12);
    expect(report.look?.sheetPath && fs.existsSync(report.look.sheetPath)).toBe(true);
    expect(report.issues.some((issue) => issue.includes("白闪"))).toBe(true);
  }, 30_000);

  it("records audio signal diagnostics and a spectrum image when the video has audio", async () => {
    process.env.VIDEO_EVAL_VISION = "0";
    const withAudio = path.join(dir, "with-audio.mp4");
    const result = await run([
      "-y",
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-af", "loudnorm=I=-14:TP=-1:LRA=11",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", withAudio,
    ], { command: "ffmpeg", timeoutSec: 30 });
    expect(result.code, result.stderr.slice(-400)).toBe(0);

    const outDir = path.join(dir, "audio-out");
    const report = await service().evaluate(withAudio, plan, outDir);
    expect(report.loudness?.withinTarget).toBe(true);
    expect(report.audio?.spectrumPath && fs.existsSync(report.audio.spectrumPath)).toBe(true);
    expect(fs.statSync(report.audio!.spectrumPath!).size).toBeGreaterThan(1000);
    expect(typeof report.audio?.noiseFloorDb).toBe("number");
    expect(typeof report.audio?.rmsLevelDb).toBe("number");
    expect(report.checks?.find((check) => check.name === "audio_signal")?.passed).toBe(true);
  }, 60_000);

  it("samples every scene interval and includes narration/visual prompt in vision review (P0-3)", async () => {
    const prev = process.env.VIDEO_EVAL_VISION;
    process.env.VIDEO_EVAL_VISION = "1";
    try {
      const video = await makeVideo("vision-scenes.mp4", "testsrc2=s=640x360");
      const scenePlan: VideogenPlan = {
        options: { title: "场景审查", aspectRatio: "16:9", fps: 30, resolution: 480 },
        estimatedDurationSec: 2,
        scenes: [
          { index: 0, narration: "第一镜讲部署流程", visualPrompt: "工程师在机房部署服务器", durationSec: 1, characters: ["c1"] },
          { index: 1, narration: "第二镜讲监控告警", visualPrompt: "大屏展示监控图表", durationSec: 1, characters: [] },
        ],
      };
      const calls: any[] = [];
      const llm = {
        config: { apiKey: "test", baseUrl: "https://opencode.ai/inference/openai/v1" },
        complete: async (req: any) => {
          calls.push(req);
          return {
            content: JSON.stringify({
              visualQuality: 80,
              watchability: 78,
              dynamism: 70,
              sync: 75,
              overall: 76,
              notes: "ok",
              issues: [],
              suggestions: [],
              sceneReviews: [
                { index: 0, timeSec: 0.5, contentMatch: 90, visualQuality: 80, continuity: 80, issues: [], suggestion: "ok" },
                { index: 1, timeSec: 1.5, contentMatch: 88, visualQuality: 79, continuity: 82, issues: [], suggestion: "ok" },
              ],
            }),
          };
        },
      } as unknown as OpencodeClient;
      const settings = { settings: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } } as unknown as SettingsService;
      const svc = new VideoEvalService(settings, llm);
      const report = await (svc as any).visionReview(video, scenePlan, 2, path.join(dir, "vision-out"), "ffmpeg");

      expect(calls.length).toBe(1);
      const promptText = JSON.stringify(calls[0].messages);
      expect(promptText).toContain("第一镜讲部署流程");
      expect(promptText).toContain("工程师在机房部署服务器");
      expect(promptText).toContain("第二镜讲监控告警");
      expect(promptText).toContain("大屏展示监控图表");
      // one frame per scene midpoint
      const imageParts = (calls[0].messages?.[0]?.content ?? []).filter((p: any) => p.type === "image_url");
      expect(imageParts.length).toBe(2);
      expect(report?.sceneReviews?.length).toBe(2);
      expect(report?.sceneReviews?.[0]?.index).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.VIDEO_EVAL_VISION;
      else process.env.VIDEO_EVAL_VISION = prev;
    }
  }, 60_000);
});
