import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";

export interface ProjectRow {
  id: string;
  title: string;
  data: string;
  createdAt: string;
  updatedAt: string;
}

/** Projects CRUD (OpenReel project JSON lives in `data`). */
@Injectable()
export class ProjectsService {
  constructor(private readonly db: DatabaseService) {}

  async list(): Promise<ProjectRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id, title, data, created_at, updated_at FROM projects ORDER BY updated_at DESC",
    );
    return rows.map((row) => this.mapRow(row));
  }

  async get(id: string): Promise<ProjectRow | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT id, title, data, created_at, updated_at FROM projects WHERE id = ?",
      [id],
    );
    return row ? this.mapRow(row) : null;
  }

  async create(project: { id?: string; title: string; data?: unknown }): Promise<ProjectRow> {
    const id = project.id ?? crypto.randomUUID();
    const now = this.db.now();
    await this.db.run("INSERT INTO projects (id, title, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [
      id,
      project.title,
      JSON.stringify(project.data ?? {}),
      now,
      now,
    ]);
    return (await this.get(id))!;
  }

  async update(id: string, patch: { title?: string; data?: unknown }): Promise<ProjectRow | null> {
    const existing = await this.get(id);
    if (!existing) return null;
    await this.db.run("UPDATE projects SET title = ?, data = ?, updated_at = ? WHERE id = ?", [
      patch.title ?? existing.title,
      patch.data !== undefined ? JSON.stringify(patch.data) : existing.data,
      this.db.now(),
      id,
    ]);
    return this.get(id);
  }

  async delete(id: string): Promise<boolean> {
    const info = await this.db.run("DELETE FROM projects WHERE id = ?", [id]);
    return info.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): ProjectRow {
    return {
      id: String(row.id),
      title: String(row.title),
      data: String(row.data ?? "{}"),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
