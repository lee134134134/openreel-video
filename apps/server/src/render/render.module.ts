import { BadRequestException, Body, Controller, Get, Module, NotFoundException, Param, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssemblyRequest } from "@openreel/plugin-sdk";
import { RenderService } from "./render.service";
import { RenderQueueService } from "./queue.service";
import { LookService, checkPlanStructure } from "./look.service";
import { validateProjectDocument, formatProjectDocumentIssue } from "../projects/project-document";
import { StorageModule } from "../storage/storage.module";
import { StorageService } from "../storage/storage.service";

interface TranscodeBody {
  uploadId: string;
  crfLevel?: number;
  preset?: string;
  scaleWidth?: number;
  scaleHeight?: number;
  fps?: number;
  /** EBU R128 normalization: true/preset name or {targetLufs, truePeakDb}. */
  loudness?: import("@openreel/plugin-sdk").LoudnessSetting;
  /** Optional local FFmpeg cleanup/EQ preset (afftdn + EQ) applied before loudness. */
  audioEnhance?: import("@openreel/plugin-sdk").AudioEnhanceSetting;
}

@Controller("render")
export class RenderController {
  constructor(
    private readonly render: RenderService,
    private readonly queue: RenderQueueService,
    private readonly storage: StorageService,
    private readonly lookService: LookService,
  ) {}

  @Get("jobs")
  list(): Promise<unknown> {
    return this.render.list();
  }

  @Get("jobs/:id/events")
  async events(@Param("id") id: string, @Res() res: Response): Promise<void> {
    if (!(await this.render.get(id))) throw new NotFoundException(`render job ${id} not found`);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    let previous = "";
    const send = async (): Promise<void> => {
      const row = await this.render.get(id);
      if (!row || res.writableEnded) return;
      const serialized = JSON.stringify(row);
      if (serialized !== previous) {
        previous = serialized;
        res.write(`data: ${serialized}\n\n`);
      }
      if (["done", "failed", "cancelled"].includes(row.state)) {
        clearInterval(poller);
        clearInterval(heartbeat);
        res.end();
      }
    };
    const poller = setInterval(() => void send(), 200);
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(": heartbeat\n\n"); }, 15000);
    res.on("close", () => { clearInterval(poller); clearInterval(heartbeat); });
    void send();
  }

  @Get("jobs/:id")
  async get(@Param("id") id: string): Promise<unknown> {
    return (await this.render.get(id)) ?? (() => { throw new NotFoundException(`render job ${id} not found`); })();
  }

  @Post("transcode")
  async transcode(@Body() body: TranscodeBody): Promise<unknown> {
    if (!body?.uploadId) throw new BadRequestException("uploadId 不能为空");
    const upload = await this.storage.get(body.uploadId);
    const transcodeOptions = {
      crfLevel: body.crfLevel,
      preset: body.preset,
      scaleWidth: body.scaleWidth,
      fps: body.fps,
      loudness: body.loudness,
      audioEnhance: body.audioEnhance,
    };
    return this.render.create("transcode", {
      input: upload.path,
      inputFiles: [{ path: upload.path, role: "video" }],
      transcodeOptions,
      outputFormat: "mp4",
    });
  }

  @Post("assemble")
  async assemble(@Body() body: AssemblyRequest): Promise<unknown> {
    if (!body?.segments?.length) throw new BadRequestException("segments 不能为空");
    if (!(body.width > 0) || !(body.height > 0) || !(body.fps > 0)) throw new BadRequestException("width/height/fps 必须为正数");
    const segments = await Promise.all(body.segments.map(async (segment) => ({
      ...segment,
      path: await this.resolveRef(segment.fileRef),
    })));
    const audioTracks = await Promise.all((body.audioTracks ?? []).map(async (track) => ({ ...track, fileRef: await this.resolveRef(track.fileRef) })));
    return this.render.create("assembly", {
      ...body,
      segments,
      audioTracks,
      outputFormat: body.outputFormat ?? "mp4",
      inputFiles: [
        ...segments.map((segment) => ({ path: segment.path, role: "video" })),
        ...audioTracks.map((track) => ({ path: track.fileRef, role: "audio" })),
      ],
    });
  }

  /**
   * "Look" preflight/self-check: contact sheet + defect scan + loudness for a
   * finished video (render job output or a file under the data dir), or
   * structural validation of a videogen plan when `plan` is supplied.
   */
  @Post("look")
  async look(
    @Body() body: {
      jobId?: string;
      videoPath?: string;
      videoUrl?: string;
      plan?: import("@openreel/plugin-sdk").VideogenPlan;
      project?: unknown;
      count?: number;
      times?: number[];
      range?: [number, number];
      noSheet?: boolean;
      /** Optional enhancement preset to preview in the audio report (read-only). */
      audioEnhance?: import("@openreel/plugin-sdk").AudioEnhanceSetting;
    },
  ): Promise<unknown> {
    if (body?.project && !body.jobId && !body.videoPath && !body.videoUrl) {
      const validation = validateProjectDocument(body.project);
      return {
        ok: validation.valid,
        issues: validation.issues.map((issue) => ({
          code: "plan-structure",
          severity: "error",
          message: formatProjectDocumentIssue(issue),
          path: issue.path,
        })),
        checks: [{ name: "project_document", passed: validation.valid, detail: validation.valid ? `version=${validation.version}` : `${validation.errors.length} issue(s)` }],
        version: validation.version,
        migrationsApplied: validation.migrationsApplied,
      };
    }
    if (body?.plan && !body.jobId && !body.videoPath && !body.videoUrl) {
      const issues = checkPlanStructure(body.plan);
      return { ok: issues.length === 0, issues, checks: [] };
    }
    let file: string | undefined;
    if (body?.jobId) {
      const job = await this.render.get(String(body.jobId));
      if (!job) throw new NotFoundException(`render job ${body.jobId} not found`);
      file = this.render.outputPath(job.id, job.outputFormat);
      if (!fs.existsSync(file)) throw new BadRequestException(`render job ${job.id} 尚无成片文件`);
    } else {
      const raw = String(body?.videoPath ?? body?.videoUrl ?? "").trim();
      if (!raw) throw new BadRequestException("需要 jobId、videoPath/videoUrl 或 plan");
      const relative = raw.startsWith("/api/files/") ? raw.slice("/api/files/".length) : raw;
      const candidates = [relative, path.basename(relative)];
      for (const candidate of candidates) {
        const resolved = this.storage.resolveDataFile(candidate.includes("/") || raw.startsWith("/api/files/") ? relative : candidate);
        if (resolved && fs.existsSync(resolved)) {
          file = resolved;
          break;
        }
      }
      if (!file) {
        const absolute = path.resolve(raw);
        const dataDir = path.dirname(this.storage.uploadDir());
        if (absolute.startsWith(dataDir + path.sep) && fs.existsSync(absolute)) file = absolute;
      }
    }
    if (!file) throw new NotFoundException("找不到要检查的视频文件");
    return this.lookService.lookVideo(file, {
      count: body.count,
      timesSec: Array.isArray(body.times) ? body.times.map(Number) : undefined,
      range: Array.isArray(body.range) && body.range.length === 2
        ? [Number(body.range[0]), Number(body.range[1])]
        : undefined,
      noSheet: body.noSheet === true,
      audioEnhance: body.audioEnhance,
    });
  }

  @Post("jobs/:id/cancel")
  async cancel(@Param("id") id: string): Promise<unknown> {
    if (!(await this.queue.cancel(id))) throw new NotFoundException(`render job ${id} not found`);
    return { ok: true, id, job: await this.render.get(id) };
  }

  private async resolveRef(ref: string): Promise<string> {
    try {
      return (await this.storage.get(ref)).path;
    } catch {
      const resolved = this.storage.resolveDataFile(ref);
      if (!resolved) throw new BadRequestException(`无法解析媒体文件: ${ref}`);
      return resolved;
    }
  }
}

@Module({
  imports: [StorageModule],
  controllers: [RenderController],
  providers: [RenderService, RenderQueueService, LookService],
  exports: [RenderService, LookService],
})
export class RenderModule {}
