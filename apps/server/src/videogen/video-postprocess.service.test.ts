import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VideogenJobDTO } from "@openreel/plugin-sdk";

const runMock = vi.hoisted(() => vi.fn());
const probeMock = vi.hoisted(() => vi.fn());

vi.mock("../render/ffmpeg.utils", () => ({
  run: runMock,
  probeVideoDurationUse: probeMock,
  hasAudioStreamUse: vi.fn(async () => true),
}));

import { VideoPostprocessService } from "./video-postprocess.service";
import type { SettingsService } from "../config/settings.module";
import type { StorageService } from "../storage/storage.service";

const tempDirs: string[] = [];

function setupJob(): { service: VideoPostprocessService; job: VideogenJobDTO; dataDir: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-postprocess-"));
  tempDirs.push(dataDir);
  const uploads = path.join(dataDir, "uploads");
  const jobs = path.join(dataDir, "jobs");
  fs.mkdirSync(uploads, { recursive: true });
  fs.mkdirSync(jobs, { recursive: true });
  const source = path.join(jobs, "abc.mp4");
  fs.writeFileSync(source, Buffer.from("source"));
  const storage = {
    uploadDir: () => uploads,
    jobsDir: () => jobs,
    resolveDataFile: (rel: string) => {
      const file = path.join(dataDir, rel);
      return fs.existsSync(file) ? file : null;
    },
  } as unknown as StorageService;
  const settings = { settings: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" } } as unknown as SettingsService;
  const job = {
    id: "job-1",
    state: "done",
    progress: 1,
    createdAt: "2026-12-20T00:00:00.000Z",
    videoUrl: "/api/files/jobs/abc.mp4",
    reviewCutUrl: "/api/files/jobs/abc.mp4",
    reviewStatus: "approved",
    eval: { passed: true },
    durationSec: 180,
    plan: {
      options: { title: "长视频", aspectRatio: "16:9", fps: 24, resolution: 480 },
      scenes: [
        { index: 0, narration: "a", durationSec: 30, visualPrompt: "a" },
        { index: 1, narration: "b", durationSec: 30, visualPrompt: "b" },
        { index: 2, narration: "c", durationSec: 60, visualPrompt: "c" },
        { index: 3, narration: "d", durationSec: 60, visualPrompt: "d" },
      ],
      estimatedDurationSec: 180,
    },
  } as unknown as VideogenJobDTO;
  return { service: new VideoPostprocessService(storage, settings), job, dataDir };
}

describe("VideoPostprocessService", () => {
  beforeEach(() => {
    runMock.mockReset();
    probeMock.mockReset();
    runMock.mockImplementation(async (args: string[]) => {
      const output = args[args.length - 1];
      fs.writeFileSync(output, Buffer.from("out"));
      return { code: 0, stdout: "", stderr: "" };
    });
    probeMock.mockResolvedValue(180);
  });

  afterEach(() => {
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("upscales a review cut to 720p with a lanczos filter and returns a files URL", async () => {
    const { service, job, dataDir } = setupJob();
    const result = await service.upscaleTo720(job);
    expect(result).toMatchObject({
      jobId: "job-1",
      url: "/api/files/jobs/abc-720p.mp4",
      resolution: 720,
      width: 1280,
      height: 720,
      aspectRatio: "16:9",
      durationSec: 180,
      codec: "h264",
    });
    const args = runMock.mock.calls[0][0] as string[];
    expect(args).toContain("libx264");
    expect(args).toContain("aac");
    expect(args.join(" ")).toContain("scale=1280:720:flags=lanczos");
    expect(fs.existsSync(path.join(dataDir, "jobs", "abc-720p.mp4"))).toBe(true);
  });

  it("extracts evenly spread 9:16 short clips aligned to scene boundaries", async () => {
    const { service, job } = setupJob();
    probeMock.mockResolvedValue(180);
    const result = await service.extractClips(job, { count: 2, targetDurationSec: 60, aspectRatio: "9:16" });
    expect(result.aspectRatio).toBe("9:16");
    expect(result.clips).toHaveLength(2);
    expect(result.clips[0]).toMatchObject({ startSec: 0, durationSec: 60, width: 720, height: 1280 });
    expect(result.clips[1]).toMatchObject({ startSec: 120, durationSec: 60, width: 720, height: 1280 });
    expect(result.clips[1].url).toBe("/api/files/jobs/abc-clip-2-9x16.mp4");
    expect(result.clips[1].sceneAligned).toBe(true);
    const filter = (runMock.mock.calls[1][0] as string[]).join(" ");
    expect(filter).toContain("scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280");
    expect(filter).toContain("-ss 120.0");
  });

  it("collapses to a single clip when the source is shorter than the target length", async () => {
    const { service, job } = setupJob();
    probeMock.mockResolvedValue(40);
    const result = await service.extractClips(job, { count: 3, targetDurationSec: 60, aspectRatio: "9:16" });
    expect(result.clips).toHaveLength(1);
    expect(result.clips[0]).toMatchObject({ startSec: 0, durationSec: 40 });
  });

  it("rejects jobs without a finished video", async () => {
    const { service, job } = setupJob();
    await expect(service.upscaleTo720({ ...job, videoUrl: undefined, reviewCutUrl: undefined })).rejects.toThrow(/尚无成片/);
  });

  it("blocks 720p upscale until the 480p review cut is approved", async () => {
    const { service, job } = setupJob();
    await expect(service.upscaleTo720({ ...job, reviewStatus: "pending" })).rejects.toThrow(/审核通过后/);
    await expect(service.upscaleTo720({ ...job, reviewStatus: "rejected" })).rejects.toThrow(/已驳回/);
    await expect(service.upscaleTo720({ ...job, eval: undefined })).rejects.toThrow(/eval 通过后/);
    await expect(service.upscaleTo720({ ...job, eval: { ...job.eval!, passed: false } })).rejects.toThrow(/eval 通过后/);
    await expect(service.upscaleTo720({ ...job, state: "running" })).rejects.toThrow(/仅已完成/);
    await expect(
      service.upscaleTo720({ ...job, plan: { ...job.plan, options: { ...job.plan.options, resolution: 720 } } }),
    ).rejects.toThrow(/仅支持从 480p/);
    expect(runMock).not.toHaveBeenCalled();
  });
});
