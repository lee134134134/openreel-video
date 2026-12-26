import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type {
  CreateMediaReviewItemInput,
  MediaReviewItemDTO,
  MediaReviewItemStatus,
  MediaReviewListResponse,
  MediaReviewTargetType,
  UpdateMediaReviewItemInput,
} from "@openreel/plugin-sdk";
import { DatabaseService } from "../database/database.module";

const TARGET_TYPES = new Set<MediaReviewTargetType>(["video", "audio"]);
const STATUSES = new Set<MediaReviewItemStatus>(["open", "fixed", "verified"]);

interface ReviewRow {
  id: string;
  target_type: string;
  target_id: string;
  round: number;
  time_sec: number;
  end_sec: number | null;
  frame: number | null;
  fps: number | null;
  segment_index: number | null;
  context_text: string | null;
  category: string;
  note: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function assertTargetType(value: unknown): MediaReviewTargetType {
  const raw = String(value ?? "").trim() as MediaReviewTargetType;
  if (!TARGET_TYPES.has(raw)) {
    throw new BadRequestException("targetType 必须是 video 或 audio");
  }
  return raw;
}

function assertTargetId(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 200) {
    throw new BadRequestException("targetId 不能为空且长度不超过 200");
  }
  return raw;
}

function assertStatus(value: unknown): MediaReviewItemStatus {
  const raw = String(value ?? "").trim() as MediaReviewItemStatus;
  if (!STATUSES.has(raw)) {
    throw new BadRequestException("status 必须是 open / fixed / verified");
  }
  return raw;
}

function cleanTime(value: unknown, label: string): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new BadRequestException(`${label} 必须是非负数字（秒）`);
  }
  return Math.round(num * 1000) / 1000;
}

function cleanOptionalInt(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

function cleanOptionalFloat(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 1000) / 1000;
}

function toDto(row: ReviewRow): MediaReviewItemDTO {
  return {
    id: String(row.id),
    targetType: String(row.target_type) as MediaReviewTargetType,
    targetId: String(row.target_id),
    round: Math.max(1, Number(row.round) || 1),
    timeSec: Number(row.time_sec) || 0,
    endSec: row.end_sec === null || row.end_sec === undefined ? undefined : Number(row.end_sec),
    frame: row.frame === null || row.frame === undefined ? undefined : Number(row.frame),
    fps: row.fps === null || row.fps === undefined ? undefined : Number(row.fps),
    segmentIndex:
      row.segment_index === null || row.segment_index === undefined ? undefined : Number(row.segment_index),
    contextText: row.context_text ?? undefined,
    category: String(row.category || "其他"),
    note: String(row.note ?? ""),
    status: (STATUSES.has(String(row.status) as MediaReviewItemStatus)
      ? String(row.status)
      : "open") as MediaReviewItemStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

@Injectable()
export class MediaReviewService {
  constructor(private readonly db: DatabaseService) {}

  async list(input: {
    targetType: string;
    targetId: string;
    round?: number;
  }): Promise<MediaReviewListResponse> {
    const targetType = assertTargetType(input.targetType);
    const targetId = assertTargetId(input.targetId);
    const hasRound = typeof input.round === "number" && Number.isFinite(input.round) && input.round >= 1;
    const rows = await this.db.query<ReviewRow>(
      `SELECT * FROM media_review_items
       WHERE target_type = ? AND target_id = ?
       ORDER BY round DESC, time_sec ASC, created_at ASC`,
      [targetType, targetId],
    );
    const allItems = rows.map(toDto);
    const currentRound = allItems.reduce((max, item) => Math.max(max, item.round), 1);
    const items = hasRound
      ? allItems.filter((item) => item.round === Math.floor(input.round!))
      : allItems;
    const counts = {
      total: allItems.length,
      open: allItems.filter((item) => item.status === "open").length,
      fixed: allItems.filter((item) => item.status === "fixed").length,
      verified: allItems.filter((item) => item.status === "verified").length,
    };
    return { targetType, targetId, currentRound, counts, items };
  }

  async create(input: CreateMediaReviewItemInput): Promise<MediaReviewItemDTO> {
    const targetType = assertTargetType(input?.targetType);
    const targetId = assertTargetId(input?.targetId);
    const timeSec = cleanTime(input?.timeSec, "timeSec");
    const note = String(input?.note ?? "").trim().slice(0, 1000);
    if (!note) throw new BadRequestException("问题说明 note 不能为空");
    const category = String(input?.category ?? "").trim().slice(0, 40) || "其他";
    const endSec =
      input?.endSec === undefined || input?.endSec === null
        ? null
        : Math.max(timeSec, cleanTime(input.endSec, "endSec"));
    const fps = cleanOptionalFloat(input?.fps);
    const frame =
      input?.frame !== undefined && input?.frame !== null
        ? cleanOptionalInt(input.frame)
        : targetType === "video" && fps
          ? Math.max(0, Math.round(timeSec * fps))
          : null;
    const segmentIndex = cleanOptionalInt(input?.segmentIndex);
    const contextText = String(input?.contextText ?? "").trim().slice(0, 300) || null;
    const round =
      typeof input?.round === "number" && Number.isFinite(input.round) && input.round >= 1
        ? Math.floor(input.round)
        : 1;
    const id = randomUUID();
    const now = this.db.now();
    await this.db.run(
      `INSERT INTO media_review_items
         (id, target_type, target_id, round, time_sec, end_sec, frame, fps, segment_index, context_text, category, note, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      [id, targetType, targetId, round, timeSec, endSec, frame, fps, segmentIndex, contextText, category, note, now, now],
    );
    const created = await this.db.get<ReviewRow>("SELECT * FROM media_review_items WHERE id = ?", [id]);
    return toDto(created!);
  }

  async update(id: string, patch: UpdateMediaReviewItemInput): Promise<MediaReviewItemDTO> {
    const existing = await this.db.get<ReviewRow>("SELECT * FROM media_review_items WHERE id = ?", [id]);
    if (!existing) throw new NotFoundException(`审片记录不存在: ${id}`);
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.timeSec !== undefined) {
      sets.push("time_sec = ?");
      values.push(cleanTime(patch.timeSec, "timeSec"));
    }
    if (patch.endSec !== undefined) {
      sets.push("end_sec = ?");
      values.push(patch.endSec === null ? null : cleanTime(patch.endSec, "endSec"));
    }
    if (patch.frame !== undefined) {
      sets.push("frame = ?");
      values.push(cleanOptionalInt(patch.frame));
    }
    if (patch.fps !== undefined) {
      sets.push("fps = ?");
      values.push(cleanOptionalFloat(patch.fps));
    }
    if (patch.segmentIndex !== undefined) {
      sets.push("segment_index = ?");
      values.push(cleanOptionalInt(patch.segmentIndex));
    }
    if (patch.contextText !== undefined) {
      sets.push("context_text = ?");
      values.push(patch.contextText === null ? null : String(patch.contextText).trim().slice(0, 300) || null);
    }
    if (patch.category !== undefined) {
      sets.push("category = ?");
      values.push(String(patch.category).trim().slice(0, 40) || "其他");
    }
    if (patch.note !== undefined) {
      const note = String(patch.note).trim().slice(0, 1000);
      if (!note) throw new BadRequestException("问题说明 note 不能为空");
      sets.push("note = ?");
      values.push(note);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(assertStatus(patch.status));
    }
    if (!sets.length) return toDto(existing);
    sets.push("updated_at = ?");
    values.push(this.db.now(), id);
    await this.db.run(`UPDATE media_review_items SET ${sets.join(", ")} WHERE id = ?`, values);
    const updated = await this.db.get<ReviewRow>("SELECT * FROM media_review_items WHERE id = ?", [id]);
    return toDto(updated!);
  }

  async remove(id: string): Promise<{ ok: boolean }> {
    const result = await this.db.run("DELETE FROM media_review_items WHERE id = ?", [id]);
    if (!Number(result.changes)) throw new NotFoundException(`审片记录不存在: ${id}`);
    return { ok: true };
  }

  async markAllFixed(input: {
    targetType: string;
    targetId: string;
    round?: number;
  }): Promise<{ updated: number }> {
    const targetType = assertTargetType(input.targetType);
    const targetId = assertTargetId(input.targetId);
    const now = this.db.now();
    const hasRound = typeof input.round === "number" && Number.isFinite(input.round) && input.round >= 1;
    const result = hasRound
      ? await this.db.run(
          `UPDATE media_review_items
           SET status = 'fixed', updated_at = ?
           WHERE target_type = ? AND target_id = ? AND round = ? AND status = 'open'`,
          [now, targetType, targetId, Math.floor(input.round!)],
        )
      : await this.db.run(
          `UPDATE media_review_items
           SET status = 'fixed', updated_at = ?
           WHERE target_type = ? AND target_id = ? AND status = 'open'`,
          [now, targetType, targetId],
        );
    return { updated: Number(result.changes) || 0 };
  }
}
