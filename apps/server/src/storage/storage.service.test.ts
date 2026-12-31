import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { StorageService } from "./storage.service";
import type { DatabaseService } from "../database/database.module";
import type { SettingsService } from "../config/settings.module";

describe("StorageService path containment", () => {
  it("resolveDataPath allows in-dataDir path and rejects traversal outside", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openreel-storage-"));
    const svc = new StorageService(
      {} as DatabaseService,
      { settings: { dataDir: root } } as unknown as SettingsService,
    );
    try {
      const inside = await svc.resolveDataPath("uploads/a.mp4");
      expect(inside).toBe(path.join(root, "uploads", "a.mp4"));

      expect(svc.resolveDataPath("../outside.mp4")).toBeNull();
      expect(svc.resolveDataPath("uploads/../../outside.mp4")).toBeNull();
      // empty string resolves to dataDir itself (inside containment); controller rejects it separately.
      expect(svc.resolveDataPath("")).toBe(path.resolve(root));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("remove refuses uploads still referenced by a TTS job", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openreel-storage-"));
    const file = path.join(root, "uploads", "take.mp3");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "audio");
    const row = {
      id: "up-1",
      filename: "take.mp3",
      path: file,
      byte_size: 5,
      kind: "tts",
      created_at: "now",
    };
    let deleted = false;
    const db = {
      get: async () => row,
      query: async () => [{ id: "job-1" }],
      run: async () => {
        deleted = true;
      },
    } as unknown as DatabaseService;
    const svc = new StorageService(db, { settings: { dataDir: root } } as unknown as SettingsService);
    try {
      await expect(svc.remove("up-1")).rejects.toMatchObject({ status: 409 });
      expect(deleted).toBe(false);
      expect(await fs.stat(file).then(() => true)).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolveDataFile returns null for missing in-dataDir file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openreel-storage-"));
    const svc = new StorageService(
      {} as DatabaseService,
      { settings: { dataDir: root } } as unknown as SettingsService,
    );
    try {
      expect(svc.resolveDataFile("uploads/missing.mp4")).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
