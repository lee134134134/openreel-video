import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import { SettingsService } from "../config/settings.module";
import * as fs from "node:fs";
import * as path from "node:path";

export interface UploadRow {
  id: string;
  filename: string;
  path: string;
  byteSize: number;
  kind: string;
  createdAt: string;
}

/** Uploaded / generated media registry. Physical files live under DATA_DIR. */
@Injectable()
export class StorageService {
  constructor(private readonly db: DatabaseService, private readonly settings: SettingsService) {}

  uploadDir(): string {
    return path.join(this.settings.settings.dataDir, "uploads");
  }

  jobsDir(): string {
    return path.join(this.settings.settings.dataDir, "jobs");
  }

  ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  }

  async register(relPath: string, filename: string, kind: string, size: number): Promise<UploadRow> {
    const abs = path.isAbsolute(relPath) ? relPath : path.join(this.settings.settings.dataDir, relPath);
    const row: UploadRow = {
      id: crypto.randomUUID(),
      filename,
      path: abs,
      byteSize: size,
      kind,
      createdAt: this.db.now(),
    };
    await this.db.run(
      "INSERT INTO uploads (id, filename, path, byte_size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [row.id, row.filename, row.path, row.byteSize, row.kind, row.createdAt],
    );
    return row;
  }

  /** Delete a registry row together with its physical file. */
  async remove(id: string): Promise<UploadRow> {
    const row = await this.get(id);
    // Audio produced by a TTS job (single-speech or a reviewed script take) is
    // referenced by the job record. Deleting it from the generic upload
    // registry (e.g. the preview "删除" button) used to orphan that job and
    // break "导出 MP3" with "配音音频文件已丢失"; keep the file instead.
    const base = path.basename(row.path);
    const jobs = await this.db.query<{ id?: string }>(
      "SELECT id FROM tts_jobs WHERE record LIKE ? OR record LIKE ? LIMIT 3",
      [`%"${id}"%`, `%${base}%`],
    );
    if (jobs.length > 0) {
      throw new ConflictException({
        statusCode: 409,
        code: "upload_in_use",
        message: "该音频仍被配音任务引用，文件已保留；如需删除请重新生成配音任务后再试。",
      });
    }
    try {
      fs.rmSync(row.path, { force: true });
    } catch {
      // The DB row must go even when the file was already removed.
    }
    await this.db.run("DELETE FROM uploads WHERE id = ?", [id]);
    return row;
  }

  async get(id: string): Promise<UploadRow> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM uploads WHERE id = ?", [id]);
    if (!row) throw new NotFoundException(`upload ${id} not found`);
    return {
      id: String(row.id),
      filename: String(row.filename),
      path: String(row.path),
      byteSize: Number(row.byte_size),
      kind: String(row.kind),
      createdAt: String(row.created_at),
    };
  }

  async list(kind?: string): Promise<UploadRow[]> {
    const sql = kind
      ? "SELECT * FROM uploads WHERE kind = ? ORDER BY created_at DESC"
      : "SELECT * FROM uploads ORDER BY created_at DESC";
    const rows = await this.db.query<Record<string, unknown>>(sql, kind ? [kind] : []);
    return rows.map((r) => ({
      id: String(r.id),
      filename: String(r.filename),
      path: String(r.path),
      byteSize: Number(r.byte_size),
      kind: String(r.kind),
      createdAt: String(r.created_at),
    }));
  }

  /** Resolve a path under dataDir without requiring existence (safe containment check). */
  resolveDataPath(relPath: string): string | null {
    const abs = path.resolve(path.join(this.settings.settings.dataDir, relPath));
    const root = path.resolve(this.settings.settings.dataDir + path.sep);
    if (!abs.startsWith(root)) return null;
    return abs;
  }

  /** Read orchestrator-approved file path (must live under dataDir). */
  resolveDataFile(relPath: string): string | null {
    const abs = this.resolveDataPath(relPath);
    if (!abs) return null;
    if (!fs.existsSync(abs)) return null;
    return abs;
  }
}
