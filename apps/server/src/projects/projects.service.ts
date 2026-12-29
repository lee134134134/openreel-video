import { BadRequestException, ConflictException, Injectable, UnprocessableEntityException } from "@nestjs/common";
import { DatabaseService, type DbTx } from "../database/database.module";
import {
  parseProjectDocument,
  validateProjectDocument,
  type ProjectDocumentIssue,
  type ProjectDocumentValidation,
} from "./project-document";

export interface ProjectRow {
  id: string;
  title: string;
  data: string;
  createdAt: string;
  updatedAt: string;
  /** Latest recorded version number (undefined when the row has no versions yet). */
  version?: number;
  /** Present only when stored project JSON fails the strict project-document reader. */
  validation?: {
    valid: false;
    errors: string[];
    issues: ProjectDocumentIssue[];
  };
}

function summarizeInvalid(validation: ProjectDocumentValidation): NonNullable<ProjectRow["validation"]> {
  return {
    valid: false,
    errors: validation.errors,
    issues: validation.issues,
  };
}

/** Projects CRUD (OpenReel project JSON lives in `data`). */
@Injectable()
export class ProjectsService {
  constructor(private readonly db: DatabaseService) {}

  /** Validate project JSON/text with the shared strict core reader. */
  validateStoredData(data: unknown): ProjectDocumentValidation {
    if (typeof data === "string") {
      return parseProjectDocument(data);
    }
    const cloned = data === undefined
      ? undefined
      : (() => {
          try {
            return JSON.parse(JSON.stringify(data)) as unknown;
          } catch {
            return data;
          }
        })();
    return validateProjectDocument(cloned);
  }

  async list(): Promise<ProjectRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id, title, data, created_at, updated_at FROM projects ORDER BY updated_at DESC",
    );
    return Promise.all(rows.map((row) => this.mapRow(row)));
  }


  async get(id: string): Promise<ProjectRow | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT id, title, data, created_at, updated_at FROM projects WHERE id = ?",
      [id],
    );
    if (!row) return null;
    const mapped = this.mapRow(row);
    if (mapped.validation) {
      throw new UnprocessableEntityException({
        error: "invalid_project_data",
        projectId: id,
        message: `Stored project data for ${id} failed validation: ${mapped.validation.errors.slice(0, 5).join("; ")}`,
        errors: mapped.validation.errors,
        issues: mapped.validation.issues,
      });
    }
    const version = await this.latestVersionNumber(id);
    return version > 0 ? { ...mapped, version } : mapped;
  }

  async create(project: { id?: string; title: string; data?: unknown; source?: string }): Promise<ProjectRow> {
    const id = project.id ?? crypto.randomUUID();
    this.assertValidInput(project.data ?? {}, "create");
    const now = this.db.now();
    const data = JSON.stringify(project.data ?? {});
    await this.db.transaction(async (tx) => {
      await tx.run("INSERT INTO projects (id, title, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [
        id,
        project.title,
        data,
        now,
        now,
      ]);
      await this.recordVersion(tx, id, project.title, data, project.source ?? "user");
    });
    return (await this.get(id))!;
  }

  async update(id: string, patch: { title?: string; data?: unknown; source?: string; baseVersion?: number }): Promise<ProjectRow | null> {
    if (patch.data !== undefined) this.assertValidInput(patch.data, "update");
    const updated = await this.db.transaction(async (tx) => {
      // Serialize all project writers on the project row. The version check,
      // data write and version snapshot must share this transaction so that
      // concurrent requests using the same baseVersion cannot both succeed.
      const raw = await tx.get<Record<string, unknown>>(
        "SELECT id, title, data, created_at, updated_at FROM projects WHERE id = ? FOR UPDATE",
        [id],
      );
      if (!raw) return false;
      const existing = this.mapRow(raw);
      if (patch.baseVersion !== undefined) {
        const latest = await this.latestVersionNumber(id, tx);
        if (latest !== patch.baseVersion) {
          const diff = this.diffSummary(existing.data, patch.data !== undefined ? JSON.stringify(patch.data) : existing.data, existing.title, patch.title ?? existing.title);
          throw new ConflictException({
            statusCode: 409,
            code: "version_conflict",
            message: "Project version conflict",
            error: "version_conflict",
            projectId: id,
            baseVersion: patch.baseVersion,
            latestVersion: latest,
            diff,
          });
        }
      }
      const title = patch.title ?? existing.title;
      const data = patch.data !== undefined ? JSON.stringify(patch.data) : existing.data;
      const result = await tx.run("UPDATE projects SET title = ?, data = ?, updated_at = ? WHERE id = ?", [
        title,
        data,
        this.db.now(),
        id,
      ]);
      if (result.changes !== 1) return false;
      await this.recordVersion(tx, id, title, data, patch.source ?? "user");
      return true;
    });
    if (!updated) return null;
    return this.get(id);
  }

  private async latestVersionNumber(projectId: string, db: DbTx = this.db): Promise<number> {
    const last = await db.get<Record<string, unknown>>(
      "SELECT version FROM project_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1",
      [projectId],
    );
    return Number(last?.version ?? 0);
  }

  private diffSummary(oldData: string, newData: string, oldTitle: string, newTitle: string): { titleChanged: boolean; dataChanged: boolean; oldBytes: number; newBytes: number; changedPaths: string[] } {
    const changedPaths: string[] = [];
    if (oldTitle !== newTitle) changedPaths.push("title");
    let oldObj: any = null; let newObj: any = null;
    try { oldObj = JSON.parse(oldData); } catch {}
    try { newObj = JSON.parse(newData); } catch {}
    if (oldObj && newObj && typeof oldObj === "object" && typeof newObj === "object") {
      const keys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)]);
      for (const k of keys) {
        const a = JSON.stringify((oldObj as any)[k]);
        const b = JSON.stringify((newObj as any)[k]);
        if (a !== b) changedPaths.push(`data.${k}`);
      }
    } else if (oldData !== newData) {
      changedPaths.push("data");
    }
    return { titleChanged: oldTitle !== newTitle, dataChanged: oldData !== newData, oldBytes: oldData.length, newBytes: newData.length, changedPaths: changedPaths.slice(0, 20) };
  }

  async listVersions(projectId: string): Promise<Array<{ id: string; projectId: string; version: number; source: string; createdAt: string; title: string }>> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id, project_id, version, source, snapshot, created_at FROM project_versions WHERE project_id = ? ORDER BY version DESC LIMIT 200",
      [projectId],
    );
    return rows.map((row) => {
      let title = "";
      try {
        title = String((JSON.parse(String(row.snapshot ?? "{}")) as { title?: string }).title ?? "");
      } catch {
        title = "";
      }
      return {
        id: String(row.id),
        projectId: String(row.project_id),
        version: Number(row.version),
        source: String(row.source),
        createdAt: String(row.created_at),
        title,
      };
    });
  }

  async restoreVersion(projectId: string, version: number): Promise<ProjectRow | null> {
    const restored = await this.db.transaction(async (tx) => {
      const existing = await tx.get<Record<string, unknown>>(
        "SELECT id, title FROM projects WHERE id = ? FOR UPDATE",
        [projectId],
      );
      if (!existing) return false;
      const row = await tx.get<Record<string, unknown>>(
        "SELECT snapshot FROM project_versions WHERE project_id = ? AND version = ?",
        [projectId, version],
      );
      if (!row) return false;
      const snapshot = JSON.parse(String(row.snapshot)) as { title?: string; data?: unknown };
      const title = snapshot.title ?? String(existing.title ?? "Untitled");
      const data = typeof snapshot.data === "string" ? snapshot.data : JSON.stringify(snapshot.data ?? {});
      this.assertValidInput(data, "restore");
      await tx.run("UPDATE projects SET title = ?, data = ?, updated_at = ? WHERE id = ?", [
        title,
        data,
        this.db.now(),
        projectId,
      ]);
      await this.recordVersion(tx, projectId, title, data, "restore");
      return true;
    });
    if (!restored) return null;
    return this.get(projectId);
  }

  async delete(id: string): Promise<boolean> {
    const info = await this.db.run("DELETE FROM projects WHERE id = ?", [id]);
    return info.changes > 0;
  }

  private async recordVersion(db: DbTx, projectId: string, title: string, data: string, source: string): Promise<void> {
    const last = await db.get<Record<string, unknown>>(
      "SELECT version FROM project_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1",
      [projectId],
    );
    const version = Number(last?.version ?? 0) + 1;
    const snapshot = JSON.stringify({ title, data });
    await db.run(
      "INSERT INTO project_versions (id, project_id, version, source, snapshot, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [crypto.randomUUID(), projectId, version, source, snapshot, this.db.now()],
    );
    await this.pruneVersions(db, projectId, 200);
  }

  private async pruneVersions(db: DbTx, projectId: string, keep: number): Promise<void> {
    const rows = await db.query<Record<string, unknown>>(
      "SELECT id FROM project_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1000 OFFSET ?",
      [projectId, keep],
    );
    for (const row of rows) {
      await db.run("DELETE FROM project_versions WHERE id = ?", [String(row.id)]);
    }
  }

  private assertValidInput(data: unknown, operation: string): void {
    const validation = this.validateStoredData(data);
    if (!validation.valid) {
      throw new BadRequestException({
        error: "invalid_project_data",
        operation,
        message: `Project data failed validation: ${validation.errors.slice(0, 5).join("; ")}`,
        errors: validation.errors,
        issues: validation.issues,
      });
    }
  }

  private mapRow(row: Record<string, unknown>): ProjectRow {
    const data = String(row.data ?? "{}");
    const validation = parseProjectDocument(data);
    const mapped: ProjectRow = {
      id: String(row.id),
      title: String(row.title),
      data,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    if (!validation.valid) {
      mapped.validation = summarizeInvalid(validation);
    }
    return mapped;
  }
}
