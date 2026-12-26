import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { SettingsService } from "../config/settings.module";
import { StorageService } from "../storage/storage.service";
import { RenderService, type RenderJobRow, type RenderQueuePort } from "./render.service";
import { executeRenderJob } from "./executors";

@Injectable()
export class RenderQueueService implements OnModuleInit, OnModuleDestroy, RenderQueuePort {
  private readonly logger = new Logger(RenderQueueService.name);
  private readonly pending: string[] = [];
  private readonly pendingSet = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly concurrency = Math.max(1, Number(process.env.OPENREEL_RENDER_CONCURRENCY ?? 1) || 1);
  private active = 0;

  constructor(
    private readonly render: RenderService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.render.setQueue(this);
    try {
      for (const row of await this.render.listRecoverable()) {
        await this.render.update(row.id, { state: "queued", stage: "服务重启后重新排队", error: "" });
        this.enqueue(row.id);
      }
    } catch (err) {
      this.logger.warn(`Render queue recovery skipped (DB unavailable): ${String((err as Error)?.message ?? err).slice(0, 240)}`);
    }
  }

  onModuleDestroy(): void {
    for (const controller of this.controllers.values()) controller.abort();
  }

  enqueue(id: string): void {
    if (this.pendingSet.has(id) || this.controllers.has(id)) return;
    this.pending.push(id);
    this.pendingSet.add(id);
    this.pump();
  }

  async cancel(id: string): Promise<boolean> {
    const row = await this.render.get(id);
    if (!row) return false;
    if (row.state === "done" || row.state === "failed" || row.state === "cancelled") return true;
    if (this.pendingSet.delete(id)) {
      const index = this.pending.indexOf(id);
      if (index >= 0) this.pending.splice(index, 1);
    }
    this.controllers.get(id)?.abort();
    await this.render.update(id, { state: "cancelled", stage: "已取消", error: "用户取消渲染" });
    return true;
  }

  private pump(): void {
    while (this.active < this.concurrency && this.pending.length) {
      const id = this.pending.shift()!;
      this.pendingSet.delete(id);
      this.active += 1;
      void this.startOne(id).finally(() => {
        this.active -= 1;
        this.controllers.delete(id);
        this.pump();
      });
    }
  }

  private async startOne(id: string): Promise<void> {
    const row = await this.render.get(id);
    if (!row || row.state === "done" || row.state === "failed" || row.state === "cancelled") return;
    await this.runOne(row);
  }

  private async runOne(row: RenderJobRow): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(row.id, controller);
    const compose = row.kind !== "transcode";
    await this.render.update(row.id, { state: "running", progress: Math.max(0.01, row.progress), stage: compose ? "FFmpeg 合成" : "FFmpeg 转码", error: "" });
    try {
      const result = await executeRenderJob(row, await this.render.payload(row.id), {
        jobsDir: this.storage.jobsDir(),
        ffmpegPath: this.settings.settings.ffmpegPath,
        ffprobePath: this.settings.settings.ffprobePath || "ffprobe",
        signal: controller.signal,
        onProgress: (fraction) => {
          if (!controller.signal.aborted) {
            void this.render.update(row.id, { progress: Math.max(0.01, Math.min(0.99, fraction)), stage: compose ? "FFmpeg 合成" : "FFmpeg 转码" });
          }
        },
        onStage: (stage) => {
          if (!controller.signal.aborted) {
            void this.render.update(row.id, { stage });
          }
        },
      });
      if (controller.signal.aborted || (await this.render.get(row.id))?.state === "cancelled") return;
      await this.render.update(row.id, {
        state: "done",
        progress: 1,
        stage: result.warnings?.length ? `完成 · ${result.warnings.length} 项提示` : "完成",
        outputUrl: result.outputUrl,
        warnings: result.warnings ?? [],
        error: "",
      });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (controller.signal.aborted || (await this.render.get(row.id))?.state === "cancelled") {
        await this.render.update(row.id, { state: "cancelled", stage: "已取消", error: "用户取消渲染" });
      } else {
        this.logger.error(`render ${row.id} failed: ${message}`);
        await this.render.update(row.id, { state: "failed", stage: "失败", error: message, logTail: message.slice(-8192) });
      }
    }
  }
}
