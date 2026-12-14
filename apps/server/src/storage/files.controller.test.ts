import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StreamableFile } from "@nestjs/common";
import type { Request, Response } from "express";
import { FilesController } from "./files.controller";
import type { StorageService } from "./storage.service";

let dir = "";

function setup(): { controller: FilesController; res: { set: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn> } } {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "files-controller-"));
  fs.mkdirSync(path.join(dir, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(dir, "uploads", "a.mp4"), Buffer.from("fake-video"));
  const storage = {
    resolveDataFile: (suffix: string) => {
      const abs = path.join(dir, suffix);
      return fs.existsSync(abs) ? abs : null;
    },
  } as unknown as StorageService;
  return { controller: new FilesController(storage), res: { set: vi.fn(), status: vi.fn() } };
}

function request(url: string): Request {
  return { originalUrl: url } as Request;
}

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("FilesController.serve", () => {
  it("serves media with a cross-origin CORP header so COEP pages can load it", async () => {
    const { controller, res } = setup();
    const result = await controller.serve(
      {},
      request("/api/files/uploads/a.mp4"),
      res as unknown as Response,
    );
    expect(result).toBeInstanceOf(StreamableFile);
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        "Content-Type": "video/mp4",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Accept-Ranges": "bytes",
      }),
    );
    expect(res.status).not.toHaveBeenCalled();
  });

  it("returns 404 for a missing file", async () => {
    const { controller, res } = setup();
    const result = await controller.serve({}, request("/api/files/uploads/missing.mp4"), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(result).toEqual({ error: "not_found" });
  });
});
