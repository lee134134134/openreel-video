import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SettingsService } from "../config/settings.module";
import type { DatabaseService } from "../database/database.module";
import { StorageService } from "./storage.service";

/**
 * StorageService's SQL contract is small (INSERT / SELECT / DELETE on
 * uploads), so the test drives it through an in-memory async table. The real
 * PostgreSQL binding is exercised by the running server.
 */
function fakeDatabase(): DatabaseService {
  const rows: Array<Record<string, unknown>> = [];
  const api = {
    now: () => new Date().toISOString(),
    async run(sql: string, params: unknown[] = []) {
      if (sql.startsWith("INSERT INTO uploads")) {
        const [id, filename, filePath, byteSize, kind, createdAt] = params;
        rows.push({ id, filename, path: filePath, byte_size: byteSize, kind, created_at: createdAt });
      } else if (sql.startsWith("DELETE FROM uploads")) {
        const index = rows.findIndex((row) => row.id === params[0]);
        if (index >= 0) rows.splice(index, 1);
      }
      return { changes: 1 };
    },
    async get(_sql: string, params: unknown[] = []) {
      return rows.find((row) => row.id === params[0]);
    },
    async query(_sql: string, params: unknown[] = []) {
      const kind = params[0];
      return kind ? rows.filter((row) => row.kind === kind) : [...rows];
    },
  };
  return api as unknown as DatabaseService;
}

describe("StorageService", () => {
  let tmp = "";
  let storage: StorageService;
  const savedDataDir = process.env.OPENREEL_DATA_DIR;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-storage-"));
    process.env.OPENREEL_DATA_DIR = tmp;
    storage = new StorageService(fakeDatabase(), new SettingsService());
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedDataDir === undefined) delete process.env.OPENREEL_DATA_DIR;
    else process.env.OPENREEL_DATA_DIR = savedDataDir;
  });

  it("persists generated files in the uploads table and removes row + file together", async () => {
    const dir = storage.uploadDir();
    storage.ensureDir(dir);
    const file = path.join(dir, "voice.wav");
    fs.writeFileSync(file, Buffer.from("RIFF"));

    const row = await storage.register(file, "voice.wav", "tts", 4);
    expect((await storage.get(row.id)).kind).toBe("tts");
    expect((await storage.list("tts")).map((item) => item.id)).toContain(row.id);

    await storage.remove(row.id);
    expect(fs.existsSync(file)).toBe(false);
    expect(await storage.list("tts")).toHaveLength(0);
  });
});
