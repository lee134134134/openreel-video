import { Body, Controller, Delete, Get, Param, Post, Put } from "@nestjs/common";
import { ProjectsService } from "./projects.service";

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
  restoreVersion(@Param("id") id: string, @Param("version") version: string): unknown {
    const parsed = Number(version);
    return this.projects.restoreVersion(id, parsed).then((row) => row ?? { error: "not_found" });
  }

  @Get(":id")
  get(@Param("id") id: string): unknown {
    return this.projects.get(id) ?? { error: "not_found" };
  }

  @Post()
  create(@Body() body: { id?: string; title: string; data?: unknown; source?: string }): unknown {
    return this.projects.create(body);
  }

  @Put(":id")
  update(@Param("id") id: string, @Body() body: { title?: string; data?: unknown; baseVersion?: number; source?: string }): unknown {
    return this.projects.update(id, body) ?? { error: "not_found" };
  }

  @Delete(":id")
  delete(@Param("id") id: string): unknown {
    return { deleted: this.projects.delete(id) };
  }
}
