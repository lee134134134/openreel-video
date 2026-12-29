import { describe, expect, it } from "vitest";
import { BadRequestException, UnprocessableEntityException } from "@nestjs/common";
import { ProjectsService } from "./projects.service";
import type { DatabaseService, DbTx } from "../database/database.module";

function validProject() {
  return {
    version: "1.2.0",
    project: {
      id: "p1",
      name: "Demo",
      createdAt: 1,
      modifiedAt: 2,
      settings: { width: 1280, height: 720, frameRate: 30, sampleRate: 48000, channels: 2 },
      mediaLibrary: {
        items: [
          {
            id: "m1",
            name: "clip.mp4",
            type: "video",
            metadata: { duration: 4, width: 1280, height: 720, frameRate: 30, codec: "h264", sampleRate: 48000, channels: 2, fileSize: 10 },
          },
        ],
      },
      timeline: {
        duration: 2,
        subtitles: [],
        markers: [],
        tracks: [
          {
            id: "t1",
            name: "Video",
            type: "video",
            locked: false,
            hidden: false,
            muted: false,
            solo: false,
            clips: [
              {
                id: "c1",
                mediaId: "m1",
                trackId: "t1",
                startTime: 0,
                duration: 2,
                inPoint: 0,
                outPoint: 2,
                volume: 1,
                effects: [],
                audioEffects: [],
                keyframes: [],
                transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
              },
            ],
            transitions: [],
          },
        ],
      },
      textClips: [],
    },
  };
}

function createDb(seed: Array<Record<string, unknown>>) {
  const rows = new Map<string, Record<string, unknown>>(seed.map((row) => [String(row.id), { ...row }]));
  const versions: Array<Record<string, unknown>> = [];
  let transactionTail: Promise<void> = Promise.resolve();
  const db = {
    now: () => "2026-01-01T00:00:00.000Z",
    query: async <T,>(sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM project_versions")) {
        const pid = String(params[0] ?? "");
        return versions.filter((v) => v.project_id === pid).sort((a,b)=>Number(b.version)-Number(a.version)) as T[];
      }
      return Array.from(rows.values()) as T[];
    },
    get: async <T,>(sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM project_versions")) {
        if (sql.includes("AND version =")) {
          const [pid, version] = params;
          return versions.find((v) => v.project_id === pid && Number(v.version) === Number(version)) as T | undefined;
        }
        const pid = String(params[0] ?? "");
        return versions.filter((v)=>v.project_id===pid).sort((a,b)=>Number(b.version)-Number(a.version))[0] as T | undefined;
      }
      return (params?.[0] !== undefined ? rows.get(String(params[0])) : undefined) as T | undefined;
    },
    run: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("INSERT INTO project_versions")) {
        const [id, project_id, version, source, snapshot, created_at] = params;
        versions.push({ id, project_id, version, source, snapshot, created_at });
        return { changes: 1 };
      }
      if (sql.startsWith("INSERT INTO projects")) {
        const [id, title, data, created, updated] = params;
        rows.set(String(id), { id, title, data, created_at: created, updated_at: updated });
        return { changes: 1 };
      }
      if (sql.startsWith("UPDATE projects")) {
        const [title, data, updated, id] = params;
        const row = rows.get(String(id));
        if (row) Object.assign(row, { title, data, updated_at: updated });
        return { changes: row ? 1 : 0 };
      }
      if (sql.startsWith("DELETE")) {
        return { changes: rows.delete(String(params[0])) ? 1 : 0 };
      }
      return { changes: 0 };
    },
    transaction: async <T,>(fn: (tx: DbTx) => Promise<T>) => {
      let release!: () => void;
      const previous = transactionTail;
      transactionTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await fn(db as unknown as DbTx);
      } finally {
        release();
      }
    },
  };
  return { db: db as unknown as DatabaseService, rows, versions };
}

function row(id: string, data: unknown, title = "Demo") {
  return { id, title, data: typeof data === "string" ? data : JSON.stringify(data), created_at: "2026-01-01", updated_at: "2026-01-01" };
}

describe("ProjectsService strict project document validation", () => {
  it("returns valid stored projects unchanged", async () => {
    const { db } = createDb([row("p1", validProject())]);
    const service = new ProjectsService(db);
    const result = await service.get("p1");
    expect(result?.id).toBe("p1");
    expect(result?.validation).toBeUndefined();
    expect((await service.list())[0].validation).toBeUndefined();
  });

  it("throws a diagnosable 422 for corrupt stored JSON and invalid fields", async () => {
    const { db } = createDb([
      row("broken-json", "{ not json"),
      row("broken-fields", { version: "1.2.0", project: { id: "x", name: "X" } }),
    ]);
    const service = new ProjectsService(db);
    await expect(service.get("broken-json")).rejects.toBeInstanceOf(UnprocessableEntityException);
    try {
      await service.get("broken-json");
    } catch (error) {
      const body = (error as UnprocessableEntityException).getResponse() as Record<string, unknown>;
      expect(body.error).toBe("invalid_project_data");
      expect(Array.isArray(body.issues)).toBe(true);
      expect(String((body.errors as string[])[0])).toContain("$");
    }
    await expect(service.get("broken-fields")).rejects.toMatchObject({
      response: expect.objectContaining({
        error: "invalid_project_data",
        errors: expect.arrayContaining([expect.stringContaining("$.project.settings")]),
      }),
    });
  });

  it("marks invalid rows in list() instead of presenting them as normal projects", async () => {
    const { db } = createDb([row("p1", validProject()), row("bad", "{\"version\":\"1.2.0\",\"project\":{}}")]);
    const service = new ProjectsService(db);
    const rows = await service.list();
    const bad = rows.find((item) => item.id === "bad");
    expect(bad?.validation?.valid).toBe(false);
    expect(bad?.validation?.errors.length).toBeGreaterThan(0);
    expect(bad?.validation?.issues[0].path).toContain("$.project");
  });

  it("rejects invalid create/update payloads with 400 and path details", async () => {
    const { db } = createDb([row("p1", validProject()), row("bad", "{}")]);
    const service = new ProjectsService(db);
    await expect(service.create({ title: "No data" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create({ title: "Bad", data: { version: "1.2.0", project: { id: "x" } } })).rejects.toMatchObject({
      response: expect.objectContaining({
        error: "invalid_project_data",
        errors: expect.arrayContaining([expect.stringContaining("$.project.name")]),
      }),
    });
    await expect(service.update("p1", { data: { version: "1.2.0", project: {} } })).rejects.toBeInstanceOf(BadRequestException);
    // A valid payload can repair a previously invalid stored row.
    const repaired = await service.update("bad", { data: validProject() });
    expect(repaired?.validation).toBeUndefined();
  });

  it("records versions on create/update and restores a selected version", async () => {
    const { db } = createDb([]);
    const service = new ProjectsService(db);
    const created = await service.create({ id: "p1", title: "V1", data: validProject() });
    expect(created.id).toBe("p1");

    const updated = await service.update("p1", { title: "V2", data: validProject(), source: "agent" });
    expect(updated?.title).toBe("V2");
    expect(updated?.version).toBe(2);

    const versions = await service.listVersions("p1");
    expect(versions.length).toBe(2);
    expect(versions[0].version).toBe(2);
    expect(versions[0].source).toBe("agent");
    expect(versions[1].version).toBe(1);

    const restored = await service.restoreVersion("p1", 1);
    expect(restored?.title).toBe("V1");
    expect(restored?.version).toBe(3);

    const versionsAfter = await service.listVersions("p1");
    expect(versionsAfter[0].version).toBe(3);
    expect(versionsAfter[0].source).toBe("restore");
  });

  it("keeps legacy project rows readable and starts versioning on the next save", async () => {
    const legacy = {
      id: "legacy",
      title: "Legacy",
      data: JSON.stringify(validProject()),
      created_at: "2025-01-01T00:00:00.000Z",
      updated_at: "2025-01-01T00:00:00.000Z",
    };
    const { db } = createDb([legacy]);
    const service = new ProjectsService(db);
    const loaded = await service.get("legacy");
    expect(loaded?.title).toBe("Legacy");
    expect(loaded?.version).toBeUndefined();
    expect(await service.listVersions("legacy")).toEqual([]);

    const updated = await service.update("legacy", { title: "Legacy v2", data: validProject(), source: "user" });
    expect(updated?.title).toBe("Legacy v2");
    expect(updated?.version).toBe(1);
    const versions = await service.listVersions("legacy");
    expect(versions.map((entry) => entry.version)).toEqual([1]);
  });

  it("rejects stale baseVersion updates with 409 conflict details", async () => {
    const { db } = createDb([]);
    const service = new ProjectsService(db);
    await service.create({ id: "p1", title: "V1", data: validProject() });
    await service.update("p1", { title: "V2", data: validProject() });
    await expect(service.update("p1", { title: "V3", data: validProject(), baseVersion: 1 })).rejects.toMatchObject({
      response: expect.objectContaining({ error: "version_conflict", baseVersion: 1, latestVersion: 2 }),
    });
    const ok = await service.update("p1", { title: "V3", data: validProject(), baseVersion: 2 });
    expect(ok?.title).toBe("V3");
  });

  it("allows only one concurrent writer for the same baseVersion", async () => {
    const { db, versions } = createDb([]);
    const service = new ProjectsService(db);
    await service.create({ id: "p1", title: "V1", data: validProject() });

    const outcomes = await Promise.allSettled([
      service.update("p1", { title: "Writer A", data: validProject(), baseVersion: 1 }),
      service.update("p1", { title: "Writer B", data: validProject(), baseVersion: 1 }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: {
        response: expect.objectContaining({
          error: "version_conflict",
          baseVersion: 1,
          latestVersion: 2,
        }),
      },
    });
    expect(versions.map((entry) => entry.version)).toEqual([1, 2]);
  });
});
