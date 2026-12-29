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
  /** Parent videogen job whose approved/evaluated rendition produced a clip path. */
  qualityGateJobId?: string;
  videoPath?: string;
  title: string;
  description?: string;
  tags?: string[];
  privacy?: "public" | "private" | "unlisted" | "draft";
  coverPath?: string;
  requestedVia?: "chat" | "panel";
  /** ISO datetime; future schedules create a scheduled record. */
  startTimeISO?: string;
  /** Explicit user confirmation for this exact destination and request metadata. */
  manualConfirm?: boolean;
}

interface StoredPublishRequest extends PublishHttpInput {
  privacy: NonNullable<PublishHttpInput["privacy"]>;
  description: string;
  requestedVia: NonNullable<PublishHttpInput["requestedVia"]>;
  targetAccount?: string;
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
  async resolveVideoPath(input: Pick<PublishHttpInput, "uploadId" | "videogenJobId" | "qualityGateJobId" | "videoPath">): Promise<string> {
    if (input.uploadId) {
      if (input.qualityGateJobId) {
        throw new BadRequestException("上传素材不能同时声明 videogen 质量门禁来源");
      }
      const upload = await this.storage.get(input.uploadId);
      return upload.path;
    }
    if (input.videogenJobId) {
      if (input.qualityGateJobId && input.qualityGateJobId !== input.videogenJobId) {
        throw new BadRequestException("videogen 任务与质量门禁来源不一致");
      }
      return await this.verifiedVideogenPublishPath(input.videogenJobId);
    }
    if (input.videoPath) {
      const videoPath = this.absolutize(String(input.videoPath));
      const looksLikeVideogenOutput = /(?:^|[\\/])videogen-[a-z0-9_-]+(?:[\\/]|$)/i.test(String(input.videoPath));
      if (looksLikeVideogenOutput && !input.qualityGateJobId) {
        throw new BadRequestException("videogen 导出或切片必须关联已审核并通过质量评估的任务");
      }
      if (input.qualityGateJobId) {
        const publishPath = await this.verifiedVideogenPublishPath(input.qualityGateJobId);
        const isClipFromJob =
          path.dirname(videoPath) === path.dirname(publishPath) &&
          /-clip-\d+-\d+x\d+\.mp4$/i.test(path.basename(videoPath));
        if (!isClipFromJob) {
          throw new BadRequestException("切片文件不属于该任务的发布输出目录");
        }
      }
      return videoPath;
    }
    throw new BadRequestException("缺少视频来源：请提供 uploadId、videogenJobId 或 videoPath");
  }

  private async verifiedVideogenPublishPath(jobId: string): Promise<string> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT state, review_status, eval_json, publish_video_path FROM videogen_jobs WHERE id = ?",
      [jobId],
    );
    if (!row) throw new BadRequestException("找不到该视频任务");
    if (String(row.state ?? "") !== "done" || String(row.review_status ?? "") !== "approved") {
      throw new BadRequestException("该视频尚未完成并通过人工审片");
    }
    let evalPassed = false;
    try {
      const report = typeof row.eval_json === "string" ? JSON.parse(row.eval_json) : row.eval_json;
      evalPassed = Boolean(report && typeof report === "object" && (report as Record<string, unknown>).passed === true);
    } catch {
      evalPassed = false;
    }
    if (!evalPassed) throw new BadRequestException("该视频尚未通过自动质量评估");
    const publishStored = row.publish_video_path === undefined || row.publish_video_path === null
      ? ""
      : String(row.publish_video_path).trim();
    if (!publishStored) throw new BadRequestException("该视频尚未生成 720p 发布版，请先完成审片与放大");
    return this.absolutize(publishStored);
  }

  private absolutize(stored: string): string {
    const raw = stored.trim();
    // Accept server URLs such as "/api/files/jobs/<id>-clip-1-9x16.mp4".
    let candidate = raw;
    const marker = candidate.indexOf("/api/files/");
    if (marker >= 0) {
      candidate = candidate.slice(marker + "/api/files/".length).split("?")[0]!.split("#")[0]!;
      try { candidate = decodeURIComponent(candidate); } catch { /* keep raw segment */ }
      if (path.isAbsolute(candidate)) return candidate;
    }
    if (path.isAbsolute(raw) && marker < 0) return raw;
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
    let storedRequest = this.storeRequest(input, scheduledAt);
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
        audit: { event: "resolve_video_failed", message, request: storedRequest },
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
        audit: { event: "credentials_invalid", message: validation.message, request: storedRequest },
      });
      throw new BadRequestException(validation.message || "凭据缺失或无效");
    }
    storedRequest = { ...storedRequest, targetAccount: validation.account };

    const requiresManual = MANUAL_CONFIRM_CONNECTORS.has(adapter.id);
    if (!input.manualConfirm) {
      return await this.state.recordPublish({
        connectorId: adapter.id,
        platform: adapter.platform,
        title: input.title,
        videoPath,
        result: { state: "awaiting_manual_confirm" },
        requestedVia,
        scheduledAt,
        idempotencyKey,
        audit: { event: "awaiting_manual_confirm", reason: "explicit_request_confirmation_required", request: storedRequest },
      });
    }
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
        audit: { event: "scheduled", scheduledAt, requiresManual, request: storedRequest },
      });
    }

    const request: PublishRequest = {
      startTimeISO: scheduledAt ?? new Date().toISOString(),
      title: input.title,
      description: input.description ?? "",
      tags: input.tags,
      privacy: input.privacy ?? "private",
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
        audit: { event: "uploading", adapter: adapter.id, request: storedRequest },
    });
    try {
      const result = await adapter.publish(request, creds as never);
      await this.state.updateRecord(uploading.id, {
        state: result.state ?? "published",
        platformPostId: result.platformPostId,
        url: result.url,
        error: "",
        audit: { event: "published", request: storedRequest, result: { platformPostId: result.platformPostId, url: result.url, state: result.state } },
      });
      return await this.state.getRecord(uploading.id);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      await this.state.updateRecord(uploading.id, {
        state: "failed",
        error: message,
        audit: { event: "failed", message, request: storedRequest },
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
    const raw = [
      input.connectorId,
      input.projectId?.trim() ?? "",
      input.videogenJobId ?? "",
      input.qualityGateJobId ?? "",
      input.uploadId ?? "",
      input.videoPath ?? "",
      input.title.trim(),
      input.description ?? "",
      JSON.stringify(input.tags ?? []),
      input.privacy ?? "private",
      input.coverPath ?? "",
      scheduledAt ?? "",
    ].join("|");
    return createHash("sha256").update(raw).digest("hex").slice(0, 32);
  }

  async confirm(recordId: string): Promise<unknown> {
    const record = await this.state.getRecord(recordId);
    if (!record) throw new BadRequestException(`记录不存在: ${recordId}`);
    if (!["awaiting_manual_confirm", "scheduled", "failed"].includes(record.state)) return record;
    this.state.ensureNotLocked();
    const adapter = this.registry.get(record.connectorId);
    const storedRequest = readStoredRequest(record.audit);
    if (!storedRequest || storedRequest.connectorId !== record.connectorId || storedRequest.title !== record.title) {
      throw new BadRequestException("该发布记录缺少可核验的发布元数据，请重新提交发布请求");
    }
    const creds = await this.mergedCredentials(adapter.id);
    const validation = await safeValidate(adapter, creds);
    if (!validation.ok) throw new BadRequestException(validation.message || "凭据缺失或无效");
    if (storedRequest.targetAccount && validation.account !== storedRequest.targetAccount) {
      throw new BadRequestException("连接器目标账号已变化，请重新提交并复核发布请求");
    }
    const videoPath = await this.resolveVideoPath(storedRequest);
    if (videoPath !== this.absolutize(record.videoPath)) {
      throw new BadRequestException("待发布成片版本已变化，请重新提交并复核");
    }
    const request: PublishRequest = {
      startTimeISO: new Date().toISOString(),
      title: storedRequest.title,
      description: storedRequest.description,
      tags: storedRequest.tags,
      privacy: storedRequest.privacy,
      videoPath,
      coverPath: storedRequest.coverPath,
      requestedVia: storedRequest.requestedVia,
    };
    await this.state.updateRecord(record.id, { state: "uploading", error: "", attemptCount: (record.attemptCount ?? 0) + 1, audit: { event: "manual_confirm_uploading", request: storedRequest } });
    try {
      const result = await adapter.publish(request, creds as never);
      await this.state.updateRecord(record.id, {
        state: result.state ?? "published",
        platformPostId: result.platformPostId,
        url: result.url,
        error: "",
        audit: { event: "published", request: storedRequest, result: { platformPostId: result.platformPostId, url: result.url, state: result.state } },
      });
      return await this.state.getRecord(record.id);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      await this.state.updateRecord(record.id, { state: "failed", error: message, audit: { event: "failed", message, request: storedRequest } });
      throw err;
    }
  }

  async runDueScheduled(): Promise<void> {
    const due = (await this.state.listRecords()).filter((r) => r.state === "scheduled" && r.scheduledAt && Date.parse(r.scheduledAt) <= Date.now());
    for (const record of due) {
      try {
        if (MANUAL_CONFIRM_CONNECTORS.has(record.connectorId)) {
          await this.state.updateRecord(record.id, { state: "awaiting_manual_confirm", error: "", audit: { event: "schedule_due_manual_gate", request: readStoredRequest(record.audit) } });
          continue;
        }
        await this.confirm(record.id);
      } catch (err) {
        this.logger.warn(`scheduled publish failed ${record.id}: ${String(err)}`);
      }
    }
  }

  private storeRequest(input: PublishHttpInput, scheduledAt?: string, targetAccount?: string): StoredPublishRequest {
    return {
      connectorId: input.connectorId,
      projectId: input.projectId?.trim() || undefined,
      uploadId: input.uploadId,
      videogenJobId: input.videogenJobId,
      qualityGateJobId: input.qualityGateJobId,
      videoPath: input.videoPath,
      title: input.title,
      description: input.description ?? "",
      tags: input.tags ? [...input.tags] : undefined,
      privacy: input.privacy ?? "private",
      coverPath: input.coverPath,
      requestedVia: input.requestedVia ?? "panel",
      startTimeISO: scheduledAt,
      targetAccount,
    };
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
  adapter: { validateCredentials(creds: never): Promise<{ ok: boolean; message?: string; account?: string }> },
  creds: unknown,
): Promise<{ ok: boolean; message?: string; account?: string }> {
  try {
    return await adapter.validateCredentials(creds as never);
  } catch (err) {
    return { ok: false, message: String((err as Error)?.message ?? err) };
  }
}

function readStoredRequest(value: unknown): StoredPublishRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const request = (value as Record<string, unknown>).request;
  if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
  const candidate = request as Record<string, unknown>;
  const privacy = candidate.privacy;
  const requestedVia = candidate.requestedVia;
  if (
    typeof candidate.connectorId !== "string" ||
    (candidate.projectId !== undefined &&
      (typeof candidate.projectId !== "string" || !candidate.projectId.trim())) ||
    typeof candidate.title !== "string" ||
    typeof candidate.description !== "string" ||
    (privacy !== "public" && privacy !== "private" && privacy !== "unlisted" && privacy !== "draft") ||
    (requestedVia !== "chat" && requestedVia !== "panel")
  ) return undefined;
  return {
    connectorId: candidate.connectorId,
    projectId: typeof candidate.projectId === "string" ? candidate.projectId.trim() : undefined,
    uploadId: typeof candidate.uploadId === "string" ? candidate.uploadId : undefined,
    videogenJobId: typeof candidate.videogenJobId === "string" ? candidate.videogenJobId : undefined,
    qualityGateJobId: typeof candidate.qualityGateJobId === "string" ? candidate.qualityGateJobId : undefined,
    videoPath: typeof candidate.videoPath === "string" ? candidate.videoPath : undefined,
    title: candidate.title,
    description: candidate.description,
    tags: Array.isArray(candidate.tags) ? candidate.tags.map(String) : undefined,
    privacy,
    coverPath: typeof candidate.coverPath === "string" ? candidate.coverPath : undefined,
    requestedVia,
    startTimeISO: typeof candidate.startTimeISO === "string" ? candidate.startTimeISO : undefined,
    targetAccount: typeof candidate.targetAccount === "string" ? candidate.targetAccount : undefined,
  };
}
