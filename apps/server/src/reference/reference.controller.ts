import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { ReferenceService } from "./reference.service";
import type { AnalyzeReferenceInput, RemixInput } from "./reference.types";

@Controller("reference")
export class ReferenceController {
  constructor(private readonly reference: ReferenceService) {}

  @Get("analyses")
  list(@Query("q") q?: string): unknown {
    return { ok: true, items: this.reference.list(q) };
  }

  @Get("analyses/:id")
  get(@Param("id") id: string): unknown {
    const analysis = this.reference.get(id);
    if (!analysis) throw new NotFoundException(`参考拆解记录不存在: ${id}`);
    return analysis;
  }

  @Post("analyses")
  analyze(@Body() body: AnalyzeReferenceInput): Promise<unknown> {
    return this.reference.analyze(body ?? {});
  }

  @Delete("analyses/:id")
  remove(@Param("id") id: string): unknown {
    if (!this.reference.remove(id)) throw new NotFoundException(`参考拆解记录不存在: ${id}`);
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
