import { Controller, Get } from "@nestjs/common";
import { VideogenService } from "../videogen/videogen.service";
import { RenderService } from "../render/render.service";
import { PublishStateService } from "../publish/publish-state.service";

@Controller("tasks")
export class TasksController {
  constructor(
    private readonly videogen: VideogenService,
    private readonly render: RenderService,
    private readonly publish: PublishStateService,
  ) {}

  @Get()
  list(): unknown {
    const videogen = this.videogen.list().map((j) => ({
      id: j.id, kind: "videogen", state: j.state, progress: j.progress, stage: j.stage,
      title: j.plan?.options?.title ?? j.id, createdAt: j.createdAt, updatedAt: j.updatedAt, error: j.error,
    }));
    const render = this.render.list().slice(0, 100).map((j: any) => ({
      id: j.id, kind: "render", state: j.state, progress: j.progress, stage: j.stage,
      title: j.kind, createdAt: j.createdAt, updatedAt: j.updatedAt, error: j.error,
    }));
    const publish = this.publish.listRecords().map((r) => ({
      id: r.id, kind: "publish", state: r.state, progress: r.state === "published" ? 1 : r.state === "failed" ? 0 : 0.5,
      stage: r.state, title: r.title, createdAt: r.createdAt, updatedAt: r.updatedAt, error: r.error,
    }));
    return [...videogen, ...render, ...publish].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 100);
  }
}
