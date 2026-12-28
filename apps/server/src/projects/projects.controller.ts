import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Put } from "@nestjs/common";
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
