import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import { MaterialsService, type MaterialKind } from "./materials.service";

@Controller("materials")
export class MaterialsController {
  constructor(private readonly materials: MaterialsService) {}

  @Get()
  list(@Query("kind") kind?: string) {
    const k = kind === "video" || kind === "image" || kind === "audio" ? (kind as MaterialKind) : undefined;
    return { ok: true, items: this.materials.list(k), dir: this.materials.dir() };
  }

  @Post("scan")
  scan() {
    return { ok: true, ...this.materials.scan(), dir: this.materials.dir() };
  }

  @Post("import")
  importLocal(@Body() body: { path?: string; kind?: MaterialKind; name?: string; tags?: string[]; source?: string }) {
    const item = this.materials.importFile(String(body?.path ?? ""), body?.kind, body?.name, Array.isArray(body?.tags) ? body.tags.map(String) : [], body?.source);
    return { ok: true, item };
  }
}
