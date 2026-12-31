import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Put, Res } from "@nestjs/common";
import type { Response } from "express";
import { edlFileName, exportProjectToEdl } from "./edl";
import { ProjectsService } from "./projects.service";

function notFound(code: string, message: string): never {
  throw new NotFoundException({ code, message, error: code });
}

@Controller("projects")
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list(): unknown {
    return this.projects.list();
  }

  @Get(":id/versions")
  listVersions(@Param("id") id: string): unknown {
    return this.projects.listVersions(id);
  }

  @Post(":id/versions/:version/restore")
  async restoreVersion(@Param("id") id: string, @Param("version") version: string): Promise<unknown> {
    const parsed = Number(version);
    const row = await this.projects.restoreVersion(id, parsed);
    if (!row) return notFound("not_found", "Project version not found");
    return row;
  }

  @Get(":id")
  get(@Param("id") id: string): unknown {
    const row = this.projects.get(id);
    if (!row) return notFound("not_found", "Project not found");
    return row;
  }

  /** CMX3600 EDL 导出（OpenFilm P1 借鉴）：视频-only 单轨 conform，供 DaVinci/FCP/Premiere 导入。 */
  @Get(":id/export.edl")
  async exportEdl(@Param("id") id: string, @Res() res: Response): Promise<void> {
    const row = await this.projects.get(id);
    if (!row) return notFound("not_found", "Project not found");
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      return notFound("invalid_project_data", "Stored project data is not valid JSON");
    }
    const wrapper = parsed as { project?: Record<string, unknown> };
    const project = (wrapper.project ?? parsed) as unknown as Parameters<typeof exportProjectToEdl>[0];
    const result = exportProjectToEdl(project);
    const filename = edlFileName(row.title || id);
    res.setHeader("Content-Type", "application/x-edl; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Edl-Events", String(result.events));
    if (result.issues.length) {
      res.setHeader(
        "X-Edl-Issues",
        encodeURIComponent(JSON.stringify(result.issues.map(({ code, clipId, message }) => ({ code, clipId, message })))),
      );
    }
    res.send(result.edl);
  }

  @Post()
  create(@Body() body: { id?: string; title: string; data?: unknown; source?: string }): unknown {
    return this.projects.create(body);
  }

  @Put(":id")
  update(@Param("id") id: string, @Body() body: { title?: string; data?: unknown; baseVersion?: number; source?: string }): unknown {
    const row = this.projects.update(id, body);
    if (!row) return notFound("not_found", "Project not found");
    return row;
  }

  @Delete(":id")
  delete(@Param("id") id: string): unknown {
    return { deleted: this.projects.delete(id) };
  }
}
