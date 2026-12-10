import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SettingsService } from "../config/settings.module";
import type { SqliteService } from "../database/database.module";
import { StorageService } from "./storage.service";

/**
 * StorageService's SQL contract is small (INSERT / SELECT / DELETE on
 * uploads), so the test drives it through an in-memory table. The real
 * node:sqlite binding is exercised by the running server.
 */
function fakeSqlite(): SqliteService {
  const rows: Array<Record<string, unknown>> = [];
  const api = {
    prepare: (sql: string) => ({
      run: (...args: unknown[]) => {
        if (sql.startsWith("INSERT INTO uploads")) {
          const [id, filename, filePath, byteSize, kind, createdAt] = args;
          rows.push({ id, filename, path: filePath, byte_size: byteSize, kind, created_at: createdAt });
        } else if (sql.startsWith("DELETE FROM uploads")) {
          const index = rows.findIndex((row) => row.id === args[0]);
          if (index >= 0) rows.splice(index, 1);
        }
      },
      get: (id: string) => rows.find((row) => row.id === id),
      all: (kind?: string) =>
        kind ? rows.filter((row) => row.kind === kind) : [...rows],
    }),
  };
  return {
    now: () => new Date().toISOString(),
    get: () => api,
  } as unknown as SqliteService;
}

describe("StorageService", () => {
  let tmp = "";
  let storage: StorageService;
  const savedDataDir = process.env.OPENREEL_DATA_DIR;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-storage-"));
    process.env.OPENREEL_DATA_DIR = tmp;
    storage = new StorageService(fakeSqlite(), new SettingsService());
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedDataDir === undefined) delete process.env.OPENREEL_DATA_DIR;
    else process.env.OPENREEL_DATA_DIR = savedDataDir;
  });

  it("persists generated files in the uploads table and removes row + file together", () => {
    const dir = storage.uploadDir();
    storage.ensureDir(dir);
    const file = path.join(dir, "voice.wav");
    fs.writeFileSync(file, Buffer.from("RIFF"));

    const row = storage.register(file, "voice.wav", "tts", 4);
    expect(storage.get(row.id).kind).toBe("tts");
    expect(storage.list("tts").map((item) => item.id)).toContain(row.id);

    storage.remove(row.id);
    expect(fs.existsSync(file)).toBe(false);
    expect(storage.list("tts")).toHaveLength(0);
  });
});
