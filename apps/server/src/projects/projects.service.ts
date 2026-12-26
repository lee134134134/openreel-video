import { BadRequestException, Injectable, UnprocessableEntityException } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import type { ProjectDocumentIssue, ProjectDocumentValidation } from "../../../../packages/core/src/storage/project-document";

type ProjectDocumentModule = typeof import("../../../../packages/core/src/storage/project-document");
let _projectDocumentModule: Promise<ProjectDocumentModule> | undefined;
function loadProjectDocumentModule(): Promise<ProjectDocumentModule> {
  _projectDocumentModule ??= import("../../../../packages/core/src/storage/project-document") as Promise<ProjectDocumentModule>;
  return _projectDocumentModule;
}

export interface ProjectRow {
  id: string;
  title: string;
  data: string;
  createdAt: string;
  updatedAt: string;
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
  async validateStoredData(data: unknown): Promise<ProjectDocumentValidation> {
    const { parseProjectDocument, validateProjectDocument } = await loadProjectDocumentModule();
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
    const mapped = await this.mapRow(row);
    if (mapped.validation) {
      throw new UnprocessableEntityException({
        error: "invalid_project_data",
        projectId: id,
        message: `Stored project data for ${id} failed validation: ${mapped.validation.errors.slice(0, 5).join("; ")}`,
        errors: mapped.validation.errors,
        issues: mapped.validation.issues,
      });
    }
    return mapped;
  }

  async create(project: { id?: string; title: string; data?: unknown }): Promise<ProjectRow> {
    const id = project.id ?? crypto.randomUUID();
    await this.assertValidInput(project.data ?? {}, "create");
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
    const raw = await this.db.get<Record<string, unknown>>(
      "SELECT id, title, data, created_at, updated_at FROM projects WHERE id = ?",
      [id],
    );
    if (!raw) return null;
    const existing = await this.mapRow(raw);
    if (patch.data !== undefined) {
      await this.assertValidInput(patch.data, "update");
    }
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

  private async assertValidInput(data: unknown, operation: string): Promise<void> {
    const validation = await this.validateStoredData(data);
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

  private async mapRow(row: Record<string, unknown>): Promise<ProjectRow> {
    const { parseProjectDocument } = await loadProjectDocumentModule();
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
