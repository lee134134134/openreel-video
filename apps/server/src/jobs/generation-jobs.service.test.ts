import { describe, expect, it } from "vitest";
import { GenerationJobsService } from "./generation-jobs.service";

function createFakeDb() {
  const rows = new Map<string, any>();
  const now = () => "2026-12-29T00:00:00.000Z";
  const db = {
    now,
    async run(sql: string, params: any[] = []) {
      if (sql.startsWith("INSERT INTO generation_jobs")) {
        const [id, kind, stage, input, projectId, parentId, createdAt, updatedAt] = params;
        rows.set(id, { id, kind, status: "queued", stage, progress: 0, input, state: null, output: null, error: null, project_id: projectId, parent_id: parentId, lease_owner: null, lease_expires_at: null, created_at: createdAt, updated_at: updatedAt });
        return { changes: 1 };
      }
      if (sql.startsWith("UPDATE generation_jobs SET status = 'running', lease_owner")) {
        const [owner, expiresAt, updatedAt, id, nowCmp] = params;
        const row = rows.get(id);
        if (!row) return { changes: 0 };
        const leaseExpired = !row.lease_expires_at || String(row.lease_expires_at) <= String(nowCmp);
        if (row.status === "queued" || (row.status === "running" && leaseExpired)) {
          Object.assign(row, { status: "running", lease_owner: owner, lease_expires_at: expiresAt, updated_at: updatedAt });
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (sql.startsWith("UPDATE generation_jobs SET lease_expires_at")) {
        const [expiresAt, updatedAt, id, owner] = params;
        const row = rows.get(id);
        if (row && row.status === "running" && row.lease_owner === owner) {
          Object.assign(row, { lease_expires_at: expiresAt, updated_at: updatedAt });
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (sql.startsWith("UPDATE generation_jobs SET status = 'queued', stage = ?")) {
        const [stage, updatedAt, id, owner] = params;
        const row = rows.get(id);
        if (row && row.status === "running" && row.lease_owner === owner) {
          Object.assign(row, { status: "queued", stage, lease_owner: null, lease_expires_at: null, updated_at: updatedAt });
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (sql.startsWith("UPDATE generation_jobs SET")) {
        // generic update from update()/updateClaimed()
        const isClaimed = sql.includes("AND lease_owner = ? AND status = 'running'");
        const id = isClaimed ? params[params.length - 2] : params[params.length - 1];
        const owner = isClaimed ? params[params.length - 1] : undefined;
        const row = rows.get(id);
        if (!row) return { changes: 0 };
        if (isClaimed && (row.lease_owner !== owner || row.status !== "running")) return { changes: 0 };
        const [status, stage, progress, state, output, error, leaseOwner, leaseExpiresAt, updatedAt] = params;
        Object.assign(row, { status, stage, progress, state, output, error, lease_owner: leaseOwner, lease_expires_at: leaseExpiresAt, updated_at: updatedAt });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async get(_sql: string, params: any[] = []) {
      return rows.get(params[0]);
    },
    async query(sql: string, params: any[] = []) {
      if (sql.includes("status = 'queued' OR (status = 'running'")) {
        const nowCmp = params[params.length - 1] ?? params[0];
        return [...rows.values()].filter((r) => r.status === "queued" || (r.status === "running" && (!r.lease_expires_at || String(r.lease_expires_at) <= String(nowCmp))));
      }
      return [...rows.values()];
    },
  };
  return { db: db as any, rows };
}

describe("GenerationJobsService cross-process leases", () => {
  it("claims queued jobs atomically and exposes claimable expired running jobs", async () => {
    const { db, rows } = createFakeDb();
    const svc = new GenerationJobsService(db);
    const job = await svc.create("videogen-script", { article: "hello" });
    const claimed = await svc.claim(job.id, "worker-a", 60_000);
    expect(claimed?.status).toBe("running");
    expect(claimed?.leaseOwner).toBe("worker-a");

    const second = await svc.claim(job.id, "worker-b", 60_000);
    expect(second).toBeUndefined();

    rows.get(job.id).lease_expires_at = "2000-01-01T00:00:00.000Z";
    const claimable = await svc.listClaimable("videogen-script");
    expect(claimable.map((j) => j.id)).toContain(job.id);

    const takeover = await svc.claim(job.id, "worker-b", 60_000);
    expect(takeover?.leaseOwner).toBe("worker-b");
  });

  it("rejects stale owner updates and releases claim back to queue", async () => {
    const { db } = createFakeDb();
    const svc = new GenerationJobsService(db);
    const job = await svc.create("videogen-script", { article: "hello" });
    await svc.claim(job.id, "worker-a", 60_000);

    const stale = await svc.updateClaimed(job.id, "worker-b", { stage: "x" });
    expect(stale).toBeUndefined();

    const ok = await svc.updateClaimed(job.id, "worker-a", { stage: "running-step", progress: 0.4 });
    expect(ok?.stage).toBe("running-step");

    const released = await svc.releaseClaim(job.id, "worker-a");
    expect(released).toBe(true);
    const after = await svc.get(job.id);
    expect(after?.status).toBe("queued");
    expect(after?.leaseOwner).toBeUndefined();
  });
});
