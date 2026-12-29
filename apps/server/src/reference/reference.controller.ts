import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { ReferenceService } from "./reference.service";
import type { AnalyzeReferenceInput, RemixInput } from "./reference.types";

@Controller("reference")
export class ReferenceController {
  constructor(private readonly reference: ReferenceService) {}

  @Get("analyses")
  async list(@Query("q") q?: string, @Query("projectId") projectId?: string): Promise<unknown> {
    return { ok: true, items: await this.reference.list(q, projectId) };
  }

  @Get("analyses/:id")
  async get(@Param("id") id: string): Promise<unknown> {
    const analysis = await this.reference.get(id);
    if (!analysis) {
      throw new NotFoundException({
        code: "not_found",
        message: `爆款复刻记录不存在: ${id}`,
        error: "not_found",
      });
    }
    return analysis;
  }

  @Post("analyses")
  analyze(@Body() body: AnalyzeReferenceInput): Promise<unknown> {
    return this.reference.analyze(body ?? {});
  }

  @Delete("analyses/:id")
  async remove(@Param("id") id: string, @Query("projectId") projectId?: string): Promise<unknown> {
    if (!(await this.reference.remove(id, projectId))) {
      throw new NotFoundException({
        code: "not_found",
        message: `爆款复刻记录不存在: ${id}`,
        error: "not_found",
      });
    }
    return { ok: true };
  }

  @Post("remix/plan")
  remixPlan(@Body() body: RemixInput): Promise<unknown> {
    return this.reference.remixPlan(body);
  }

  @Post("remix/jobs")
  remixJob(@Body() body: RemixInput): Promise<unknown> {
    return this.reference.remixJob(body);
  }
}
