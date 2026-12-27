import { Injectable, BadRequestException, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { StorageService } from "../storage/storage.service";
import { DatabaseService } from "../database/database.module";
import { PublishRegistry } from "../registry/registry.module";
import { PublishStateService } from "./publish-state.service";
import type { PublishRequest, PublishResult, PublishStatus } from "@openreel/plugin-sdk";

export interface PublishHttpInput {
  connectorId: string;
  projectId?: string;
  uploadId?: string;
  videogenJobId?: string;
  videoPath?: string;
  title: string;
  description?: string;
  tags?: string[];
  privacy?: "public" | "private" | "unlisted" | "draft";
  coverPath?: string;
  requestedVia?: "chat" | "panel";
  /** ISO datetime; future schedules create a scheduled record. */
  startTimeISO?: string;
  /** Explicit confirmation for platforms that require manual gate. */
  manualConfirm?: boolean;
}

const MANUAL_CONFIRM_CONNECTORS = new Set([
  "publish-bilibili",
  "publish-douyin",
  "publish-xiaohongshu",
  "publish-kuaishou",
  "publish-ximalaya",
]);

/** Platform-agnostic dispatch: resolves media, credentials, adapter, records. */
@Injectable()
export class PublishService {
  private readonly logger = new Logger(PublishService.name);

  constructor(
    private readonly registry: PublishRegistry,
    private readonly state: PublishStateService,
    private readonly storage: StorageService,
    private readonly db: DatabaseService,
  ) {}

  async mergedCredentials(connectorId: string): Promise<Record<string, unknown>> {
    return { ...this.state.envCredentials(connectorId), ...(await this.state.getCredentials(connectorId)) };
  }

  /** Resolve absolute media path from uploadId, videogenJobId, or direct path. */
  async resolveVideoPath(input: Pick<PublishHttpInput, "uploadId" | "videogenJobId" | "videoPath">): Promise<string> {
    if (input.uploadId) {
      const upload = await this.storage.get(input.uploadId);
      return upload.path;
    }
    if (input.videogenJobId) {
      const row = await this.db.get<Record<string, unknown>>(
        "SELECT video_path, publish_video_path FROM videogen_jobs WHERE id = ?",
        [input.videogenJobId],
      );
      // Prefer the 720p publish rendition generated after review; fall back to
      // the 480p review cut when no publish rendition exists yet.
      const publishStored = row?.publish_video_path === undefined || row?.publish_video_path === null
        ? ""
        : String(row.publish_video_path).trim();
      const stored = publishStored || (row?.video_path === undefined || row?.video_path === null ? "" : String(row.video_path));
      if (!stored) throw new BadRequestException("该生成任务尚未产出成片，请等待渲染完成");
      return this.absolutize(stored);
    }
    if (input.videoPath) {
      return this.absolutize(String(input.videoPath));
    }
    throw new BadRequestException("缺少视频来源：请提供 uploadId、videogenJobId 或 videoPath");
  }

  private absolutize(stored: string): string {
    const raw = stored.trim();
    if (path.isAbsolute(raw)) return raw;
    // Accept server URLs such as "/api/files/jobs/<id>-clip-1-9x16.mp4".
    let candidate = raw;
    const marker = candidate.indexOf("/api/files/");
    if (marker >= 0) {
      candidate = candidate.slice(marker + "/api/files/".length).split("?")[0]!.split("#")[0]!;
      try { candidate = decodeURIComponent(candidate); } catch { /* keep raw segment */ }
      if (path.isAbsolute(candidate)) return candidate;
    }
    // rel paths look like "jobs/<id>.mp4" or "uploads/<file>"
    const resolved = this.storage.resolveDataFile(candidate)
      ?? this.storage.resolveDataFile(`jobs/${candidate}`)
      ?? this.storage.resolveDataFile(`jobs/${path.basename(candidate)}`);
    if (resolved) return resolved;
    throw new BadRequestException(`成片文件不存在: ${stored}`);
  }

  async publish(input: PublishHttpInput): Promise<unknown> {
    this.state.ensureNotLocked();
    const adapter = this.registry.get(input.connectorId);
    const creds = await this.mergedCredentials(adapter.id);
    const requestedVia = input.requestedVia ?? "panel";
    const scheduledAt = this.normalizeSchedule(input.startTimeISO);
    const idempotencyKey = this.idempotencyKey(input, scheduledAt);

    const existing = await this.state.findByIdempotencyKey(idempotencyKey);
    if (existing && !["failed", "canceled"].includes(existing.state)) {
      return existing;
    }

    let videoPath: string;
    try {
      videoPath = await this.resolveVideoPath(input);
    } catch (err) {
      const message = err instanceof BadRequestException ? err.message : String(err);
      await this.state.recordPublish({
        connectorId: adapter.id,
        platform: adapter.platform,
        title: input.title,
        videoPath: "",
        error: message,
        requestedVia,
        scheduledAt,
        idempotencyKey,
        audit: { event: "resolve_video_failed", message },
      });
      throw new BadRequestException(message);
    }

    const validation = await safeValidate(adapter, creds);
    if (!validation.ok) {
      await this.state.recordPublish({
        connectorId: adapter.id,
        platform: adapter.platform,
        title: input.title,
        videoPath,
        error: validation.message || "凭据校验未通过",
        requestedVia,
        scheduledAt,
        idempotencyKey,
        audit: { event: "credentials_invalid", message: validation.message },
      });
      throw new BadRequestException(validation.message || "凭据缺失或无效");
    }

    const requiresManual = MANUAL_CONFIRM_CONNECTORS.has(adapter.id);
    if (scheduledAt && new Date(scheduledAt).getTime() > Date.now() + 30_000) {
      return await this.state.recordPublish({
        connectorId: adapter.id,
        platform: adapter.platform,
        title: input.title,
        videoPath,
        result: { state: "scheduled" },
        requestedVia,
        scheduledAt,
        idempotencyKey,
        audit: { event: "scheduled", scheduledAt, requiresManual },
      });
    }
    if (requiresManual && !input.manualConfirm) {
      return await this.state.recordPublish({
        connectorId: adapter.id,
        platform: adapter.platform,
        title: input.title,
        videoPath,
        result: { state: "awaiting_manual_confirm" },
        requestedVia,
        scheduledAt,
        idempotencyKey,
        audit: { event: "awaiting_manual_confirm", reason: "domestic_platform_manual_gate" },
      });
    }

    const request: PublishRequest = {
      startTimeISO: scheduledAt ?? new Date().toISOString(),
      title: input.title,
      description: input.description ?? "",
      tags: input.tags,
      privacy: input.privacy ?? "public",
      videoPath,
      coverPath: input.coverPath,
      requestedVia,
    };
    const uploading = await this.state.recordPublish({
      connectorId: adapter.id,
      platform: adapter.platform,
      title: input.title,
      videoPath,
      result: { state: "uploading" },
      requestedVia,
      scheduledAt,
      idempotencyKey,
      attemptCount: 1,
      audit: { event: "uploading", adapter: adapter.id },
    });
    try {
      const result = await adapter.publish(request, creds as never);
      await this.state.updateRecord(uploading.id, {
        state: result.state ?? "published",
        platformPostId: result.platformPostId,
        url: result.url,
        error: "",
        audit: { event: "published", result: { platformPostId: result.platformPostId, url: result.url, state: result.state } },
      });
      return await this.state.getRecord(uploading.id);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      await this.state.updateRecord(uploading.id, {
        state: "failed",
        error: message,
        audit: { event: "failed", message },
      });
      throw err;
    }
  }

  private normalizeSchedule(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const t = Date.parse(value);
    if (!Number.isFinite(t)) return undefined;
    return new Date(t).toISOString();
  }

  private idempotencyKey(input: PublishHttpInput, scheduledAt?: string): string {
    const raw = [input.connectorId, input.videogenJobId ?? "", input.uploadId ?? "", input.videoPath ?? "", input.title.trim(), scheduledAt ?? ""].join("|");
    return createHash("sha256").update(raw).digest("hex").slice(0, 32);
  }

  async confirm(recordId: string): Promise<unknown> {
    const record = await this.state.getRecord(recordId);
    if (!record) throw new BadRequestException(`记录不存在: ${recordId}`);
    if (!["awaiting_manual_confirm", "scheduled", "failed"].includes(record.state)) return record;
    this.state.ensureNotLocked();
    const adapter = this.registry.get(record.connectorId);
    const creds = await this.mergedCredentials(adapter.id);
    const validation = await safeValidate(adapter, creds);
    if (!validation.ok) throw new BadRequestException(validation.message || "凭据缺失或无效");
    const videoPath = this.absolutize(record.videoPath);
    await this.state.updateRecord(record.id, { state: "uploading", error: "", attemptCount: (record.attemptCount ?? 0) + 1, audit: { event: "manual_confirm_uploading" } });
    try {
      const result = await adapter.publish({
        startTimeISO: new Date().toISOString(),
        title: record.title,
        description: "",
        videoPath,
        requestedVia: record.requestedVia ?? "panel",
      }, creds as never);
      await this.state.updateRecord(record.id, {
        state: result.state ?? "published",
        platformPostId: result.platformPostId,
        url: result.url,
        error: "",
        audit: { event: "published", result: { platformPostId: result.platformPostId, url: result.url, state: result.state } },
      });
      return await this.state.getRecord(record.id);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      await this.state.updateRecord(record.id, { state: "failed", error: message, audit: { event: "failed", message } });
      throw err;
    }
  }

  async runDueScheduled(): Promise<void> {
    const due = (await this.state.listRecords()).filter((r) => r.state === "scheduled" && r.scheduledAt && Date.parse(r.scheduledAt) <= Date.now());
    for (const record of due) {
      try {
        if (MANUAL_CONFIRM_CONNECTORS.has(record.connectorId)) {
          await this.state.updateRecord(record.id, { state: "awaiting_manual_confirm", error: "", audit: { event: "schedule_due_manual_gate" } });
          continue;
        }
        await this.confirm(record.id);
      } catch (err) {
        this.logger.warn(`scheduled publish failed ${record.id}: ${String(err)}`);
      }
    }
  }

  async authorizeUrl(connectorId: string): Promise<{ url: string }> {
    const adapter = this.registry.get(connectorId);
    if (!adapter.oauth) {
      throw new BadRequestException(`连接器 ${connectorId} 不使用 OAuth 授权流程`);
    }
    const callback = `http://localhost:${this.settingsPort()}/api/publish/oauth/${adapter.id}/callback`;
    return { url: adapter.oauth.authorizeUrl((await this.mergedCredentials(adapter.id)) as never, callback) };
  }

  async oauthCallback(connectorId: string, code: string): Promise<{ ok: boolean; message: string }> {
    const adapter = this.registry.get(connectorId);
    if (!adapter.oauth) throw new BadRequestException(`连接器 ${connectorId} 不使用 OAuth`);
    const callback = `http://localhost:${this.settingsPort()}/api/publish/oauth/${adapter.id}/callback`;
    try {
      await adapter.oauth.exchangeCode((await this.mergedCredentials(adapter.id)) as never, code, callback);
      return { ok: true, message: "授权完成" };
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      this.logger.warn(`oauth exchange failed for ${connectorId}: ${message}`);
      return { ok: false, message };
    }
  }

  async recordStatus(recordId: string): Promise<PublishStatus> {
    const record = await this.state.getRecord(recordId);
    if (!record) throw new BadRequestException(`记录不存在: ${recordId}`);
    const adapter = this.registry.get(record.connectorId);
    const result = {
      platformPostId: record.platformPostId ?? "",
      url: record.url,
      state: record.state,
      raw: undefined,
    } as PublishResult;
    const status = await adapter.status(result);
    await this.state.updateRecord(record.id, { state: status.state });
    return status;
  }

  private settingsPort(): number {
    return Number(process.env.PORT ?? 4000);
  }
}

async function safeValidate(
  adapter: { validateCredentials(creds: never): Promise<{ ok: boolean; message?: string }> },
  creds: unknown,
): Promise<{ ok: boolean; message?: string }> {
  try {
    return await adapter.validateCredentials(creds as never);
  } catch (err) {
    return { ok: false, message: String((err as Error)?.message ?? err) };
  }
}
