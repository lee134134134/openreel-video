import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";
import { RenderService } from "./render.service";

describe("RenderService compose resume", () => {
  let db: DatabaseService;
  let service: RenderService;

  beforeEach(() => {
    db = createTestDatabase();
    service = new RenderService(db, null as never, null as never);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("reuses a compose only when the input signature matches", async () => {
    const created = await service.create("videogen-compose", {
      videogenJobId: "video-1",
      renderSignature: "signature-a",
      clips: [],
    });

    expect((await service.findReusableVideogenCompose("video-1", "signature-a"))?.id).toBe(created.id);
    expect(await service.findReusableVideogenCompose("video-1", "signature-b")).toBeUndefined();
    expect(await service.findReusableVideogenCompose("other-video", "signature-a")).toBeUndefined();
  });

  it("cancels older active composes but keeps the new render", async () => {
    const queue = { enqueue: vi.fn(), cancel: vi.fn(() => true) };
    service.setQueue(queue);
    const stale = await service.create("videogen-compose", {
      videogenJobId: "video-1",
      renderSignature: "old",
      clips: [],
    });
    const current = await service.create("videogen-compose", {
      videogenJobId: "video-1",
      renderSignature: "new",
      clips: [],
    });

    await service.supersedeVideogenComposes("video-1", current.id);

    expect(queue.cancel).toHaveBeenCalledTimes(1);
    expect(queue.cancel).toHaveBeenCalledWith(stale.id);
  });
});
