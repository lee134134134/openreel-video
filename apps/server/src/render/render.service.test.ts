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

  it("allows only one worker to claim a queued render and rejects stale-owner writes", async () => {
    const job = await service.create("assemble", { segments: [] });

    const first = await service.claim(job.id, "worker-a", 60_000);
    const second = await service.claim(job.id, "worker-b", 60_000);

    expect(first?.state).toBe("running");
    expect(second).toBeUndefined();
    expect(await service.updateClaimed(job.id, "worker-b", { progress: 0.9 })).toBe(false);
    expect(await service.updateClaimed(job.id, "worker-a", { progress: 0.5 })).toBe(true);
    expect((await service.get(job.id))?.progress).toBe(0.5);
  });

  it("reclaims an expired lease and prevents the previous owner from completing it", async () => {
    const job = await service.create("assemble", { segments: [] });
    await service.claim(job.id, "worker-a", 60_000);
    await db.run(
      "UPDATE render_jobs SET lease_expires_at = ? WHERE id = ?",
      ["2000-01-01T00:00:00.000Z", job.id],
    );

    expect((await service.listClaimable()).map((candidate) => candidate.id)).toContain(job.id);
    const takeover = await service.claim(job.id, "worker-b", 60_000);

    expect(takeover?.state).toBe("running");
    expect(await service.updateClaimed(job.id, "worker-a", { state: "done", outputUrl: "/stale.mp4" })).toBe(false);
    expect(await service.updateClaimed(job.id, "worker-b", { state: "done", outputUrl: "/fresh.mp4" })).toBe(true);
    expect((await service.get(job.id))?.outputUrl).toBe("/fresh.mp4");
    expect((await service.listClaimable()).map((candidate) => candidate.id)).not.toContain(job.id);
  });

  it("releases a claimed render back to the durable queue for graceful restart", async () => {
    const job = await service.create("assemble", { segments: [] });
    await service.claim(job.id, "worker-a", 60_000);

    expect(await service.releaseClaim(job.id, "worker-a")).toBe(true);
    expect((await service.get(job.id))?.state).toBe("queued");
    expect((await service.listClaimable()).map((candidate) => candidate.id)).toContain(job.id);
  });

  it("clears the lease when a render is cancelled", async () => {
    const job = await service.create("assemble", { segments: [] });
    await service.claim(job.id, "worker-a", 60_000);

    await service.update(job.id, { state: "cancelled", stage: "已取消" });

    expect(await service.renewLease(job.id, "worker-a", 60_000)).toBe(false);
    expect(await service.updateClaimed(job.id, "worker-a", { state: "done" })).toBe(false);
    expect((await service.get(job.id))?.state).toBe("cancelled");
  });
});
