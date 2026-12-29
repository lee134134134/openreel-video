import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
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
  private readonly running = new Map<string, Promise<void>>();
  private readonly concurrency = Math.max(1, Number(process.env.OPENREEL_RENDER_CONCURRENCY ?? 1) || 1);
  private readonly leaseMs = Math.max(10_000, Number(process.env.OPENREEL_RENDER_LEASE_MS ?? 60_000) || 60_000);
  private readonly recoveryPollMs = Math.max(1_000, Number(process.env.OPENREEL_RENDER_RECOVERY_POLL_MS ?? 5_000) || 5_000);
  private readonly owner = `${process.pid}:${randomUUID()}`;
  private active = 0;
  private shuttingDown = false;
  private recoveryTimer?: NodeJS.Timeout;

  constructor(
    private readonly render: RenderService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.render.setQueue(this);
    await this.recoverClaimable();
    this.recoveryTimer = setInterval(() => void this.recoverClaimable(), this.recoveryPollMs);
    this.recoveryTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    for (const controller of this.controllers.values()) controller.abort("shutdown");
    await Promise.allSettled([...this.running.values()]);
  }

  enqueue(id: string): void {
    if (this.shuttingDown) return;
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
    this.controllers.get(id)?.abort("user-cancelled");
    await this.render.update(id, { state: "cancelled", stage: "已取消", error: "用户取消渲染" });
    return true;
  }

  private pump(): void {
    while (!this.shuttingDown && this.active < this.concurrency && this.pending.length) {
      const id = this.pending.shift()!;
      this.pendingSet.delete(id);
      this.active += 1;
      const task = this.startOne(id).catch((err) => {
        this.logger.error(`render queue worker ${id} failed before execution: ${String((err as Error)?.message ?? err)}`);
      }).finally(() => {
        this.active -= 1;
        this.controllers.delete(id);
        this.running.delete(id);
        this.pump();
      });
      this.running.set(id, task);
    }
  }

  private async recoverClaimable(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      for (const row of await this.render.listClaimable()) this.enqueue(row.id);
    } catch (err) {
      this.logger.warn(`Render queue recovery skipped (DB unavailable): ${String((err as Error)?.message ?? err).slice(0, 240)}`);
    }
  }

  private async startOne(id: string): Promise<void> {
    const row = await this.render.get(id);
    if (!row || row.state === "done" || row.state === "failed" || row.state === "cancelled") return;
    await this.runOne(row);
  }

  private async runOne(row: RenderJobRow): Promise<void> {
    const claimed = await this.render.claim(row.id, this.owner, this.leaseMs);
    if (!claimed) return;
    if (this.shuttingDown) {
      await this.render.releaseClaim(row.id, this.owner);
      return;
    }
    const controller = new AbortController();
    this.controllers.set(row.id, controller);
    const compose = row.kind !== "transcode";
    const started = await this.render.updateClaimed(row.id, this.owner, {
      state: "running",
      progress: Math.max(0.01, claimed.progress),
      stage: compose ? "FFmpeg 合成" : "FFmpeg 转码",
      error: "",
    });
    if (!started) {
      controller.abort("lease-lost");
      return;
    }
    const heartbeat = setInterval(() => {
      void this.render.renewLease(row.id, this.owner, this.leaseMs).then((renewed) => {
        if (!renewed) controller.abort("lease-lost");
      }).catch(() => controller.abort("lease-lost"));
    }, Math.max(1_000, Math.floor(this.leaseMs / 3)));
    heartbeat.unref?.();
    try {
      const result = await executeRenderJob(row, await this.render.payload(row.id), {
        jobsDir: this.storage.jobsDir(),
        ffmpegPath: this.settings.settings.ffmpegPath,
        ffprobePath: this.settings.settings.ffprobePath || "ffprobe",
        signal: controller.signal,
        onProgress: (fraction) => {
          if (!controller.signal.aborted) {
            void this.render.updateClaimed(row.id, this.owner, {
              progress: Math.max(0.01, Math.min(0.99, fraction)),
              stage: compose ? "FFmpeg 合成" : "FFmpeg 转码",
            }).then((updated) => {
              if (!updated) controller.abort("lease-lost");
            }).catch(() => controller.abort("lease-lost"));
          }
        },
        onStage: (stage) => {
          if (!controller.signal.aborted) {
            void this.render.updateClaimed(row.id, this.owner, { stage }).then((updated) => {
              if (!updated) controller.abort("lease-lost");
            }).catch(() => controller.abort("lease-lost"));
          }
        },
      });
      if (controller.signal.aborted || this.shuttingDown || (await this.render.get(row.id))?.state === "cancelled") {
        if (this.shuttingDown) await this.render.releaseClaim(row.id, this.owner);
        return;
      }
      await this.render.updateClaimed(row.id, this.owner, {
        state: "done",
        progress: 1,
        stage: result.warnings?.length ? `完成 · ${result.warnings.length} 项提示` : "完成",
        outputUrl: result.outputUrl,
        warnings: result.warnings ?? [],
        error: "",
      });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      const current = await this.render.get(row.id);
      if (this.shuttingDown || controller.signal.reason === "shutdown") {
        await this.render.releaseClaim(row.id, this.owner);
      } else if (current?.state === "cancelled") {
        // Cancellation is persisted by cancel(); do not let an old worker overwrite it.
      } else if (controller.signal.reason === "lease-lost") {
        // A different worker owns this job now; stale worker writes are forbidden.
      } else if (controller.signal.aborted) {
        await this.render.updateClaimed(row.id, this.owner, { state: "cancelled", stage: "已取消", error: "用户取消渲染" });
      } else {
        this.logger.error(`render ${row.id} failed: ${message}`);
        await this.render.updateClaimed(row.id, this.owner, { state: "failed", stage: "失败", error: message, logTail: message.slice(-8192) });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
