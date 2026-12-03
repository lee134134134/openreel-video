import { Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { SqliteService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import { decryptJsonSafe, encryptJson } from "../config/secret-box";
import type { PublishRecord } from "@openreel/plugin-sdk";

/**
 * Publish persistence + credential storage.
 * Credentials are stored per connector in plugin_state row
 * `connector:<id>` (enabled=0 disabled), encrypted at rest with
 * OPENREEL_SECRET (AES-256-GCM, see config/secret-box.ts).
 */
@Injectable()
export class PublishStateService {
  private readonly logger = new Logger(PublishStateService.name);

  constructor(
    private readonly sqlite: SqliteService,
    private readonly settings: SettingsService,
  ) {}

  recordPublish(input: { connectorId: string; platform: string; title: string; videoPath: string; result?: { platformPostId?: string; url?: string; state?: string }, raw?: unknown, error?: string; scheduledAt?: string; requestedVia?: "chat" | "panel"; idempotencyKey?: string; audit?: unknown; attemptCount?: number }): PublishRecord {
    const db = this.sqlite.get();
    const now = this.sqlite.now();
    const id = crypto.randomUUID();
    db.prepare(
      "INSERT INTO publish_records (id, platform, connector_id, state, platform_post_id, url, title, video_path, response_raw, error, scheduled_at, idempotency_key, requested_via, audit, attempt_count, last_checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      input.platform,
      input.connectorId,
      input.result?.state ?? (input.error ? "failed" : "unknown"),
      input.result?.platformPostId ?? null,
      input.result?.url ?? null,
      input.title,
      input.videoPath,
      input.raw ? JSON.stringify(input.raw).slice(0, 8000) : null,
      input.error ?? null,
      input.scheduledAt ?? null,
      input.idempotencyKey ?? null,
      input.requestedVia ?? null,
      input.audit ? JSON.stringify(input.audit).slice(0, 8000) : null,
      input.attemptCount ?? 0,
      null,
      now,
      now,
    );
    return this.getRecord(id)!;
  }

  findByIdempotencyKey(key: string): PublishRecord | undefined {
    const row = this.sqlite.get().prepare("SELECT * FROM publish_records WHERE idempotency_key = ? ORDER BY created_at DESC LIMIT 1").get(key) as Record<string, unknown> | undefined;
    return row ? this.mapRecord(row) : undefined;
  }

  listRecords(): PublishRecord[] {
    const rows = this.sqlite.get().prepare("SELECT * FROM publish_records ORDER BY created_at DESC LIMIT 200").all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  getRecord(id: string): PublishRecord | undefined {
    const row = this.sqlite.get().prepare("SELECT * FROM publish_records WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRecord(row) : undefined;
  }

  updateRecord(id: string, patch: { state?: string; platformPostId?: string; url?: string; error?: string; scheduledAt?: string; audit?: unknown; attemptCount?: number; lastCheckedAt?: string }): void {
    const db = this.sqlite.get();
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.platformPostId !== undefined) { sets.push("platform_post_id = ?"); values.push(patch.platformPostId); }
    if (patch.url !== undefined) { sets.push("url = ?"); values.push(patch.url); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.scheduledAt !== undefined) { sets.push("scheduled_at = ?"); values.push(patch.scheduledAt); }
    if (patch.audit !== undefined) { sets.push("audit = ?"); values.push(JSON.stringify(patch.audit).slice(0, 8000)); }
    if (patch.attemptCount !== undefined) { sets.push("attempt_count = ?"); values.push(patch.attemptCount); }
    if (patch.lastCheckedAt !== undefined) { sets.push("last_checked_at = ?"); values.push(patch.lastCheckedAt); }
    if (!sets.length) return;
    sets.push("updated_at = ?"); values.push(this.sqlite.now(), id);
    db.prepare(`UPDATE publish_records SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  /* connector credentials stored in plugin_state: manifest_id = connector:<id> */

  getCredentials(connectorId: string): Record<string, unknown> | null {
    const db = this.sqlite.get();
    const readRow = (key: string): Record<string, unknown> | null => {
      const row = db.prepare("SELECT credentials FROM plugin_state WHERE manifest_id = ?").get(key) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      return decryptJsonSafe(String(row.credentials ?? ""), this.settings.settings.secret, (err) =>
        this.logger.warn(`凭据无法解密（${key}）：${err.message}`),
      );
    };
    // Tokens persisted by the plugin itself (ctx.store) live under the plain
    // manifest id; Plugin Center form saves live under `connector:<id>`.
    const pluginRow = readRow(connectorId);
    const connectorRow = readRow(`connector:${connectorId}`);
    if (!pluginRow && !connectorRow) return null;
    return { ...(pluginRow ?? {}), ...(connectorRow ?? {}) };
  }

  setCredentials(connectorId: string, credentials: Record<string, unknown>): void {
    const db = this.sqlite.get();
    db.prepare(
      "INSERT INTO plugin_state (manifest_id, enabled, credentials, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(manifest_id) DO UPDATE SET credentials = excluded.credentials, updated_at = excluded.updated_at",
    ).run(
      `connector:${connectorId}`,
      encryptJson(credentials, this.settings.settings.secret),
      this.sqlite.now(),
    );
  }

  /** Env fallback: OPENREEL_PLUGIN_<ID>_<KEY> → { "<key lowercase>": value }. */
  envCredentials(connectorId: string): Record<string, unknown> {
    const prefix = `OPENREEL_PLUGIN_${connectorId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || !key.startsWith(prefix)) continue;
      const field = key.slice(prefix.length);
      if (!field) continue;
      env[field.toLowerCase()] = value;
    }
    void this.settings;
    return env;
  }

  ensureNotLocked(): void {
    if (process.env.OPENREEL_DISABLE_PUBLISH === "1") {
      throw new UnauthorizedException("publishing disabled by server config");
    }
  }

  private mapRecord(r: Record<string, unknown>): PublishRecord {
    return {
      id: String(r.id),
      platform: String(r.platform),
      connectorId: String(r.connector_id),
      state: String(r.state),
      platformPostId: r.platform_post_id ? String(r.platform_post_id) : undefined,
      url: r.url ? String(r.url) : undefined,
      title: String(r.title),
      videoPath: String(r.video_path),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      error: r.error ? String(r.error) : undefined,
      scheduledAt: r.scheduled_at ? String(r.scheduled_at) : undefined,
      requestedVia: r.requested_via === "chat" || r.requested_via === "panel" ? r.requested_via : undefined,
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      attemptCount: r.attempt_count === null || r.attempt_count === undefined ? undefined : Number(r.attempt_count),
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : undefined,
    };
  }
}
