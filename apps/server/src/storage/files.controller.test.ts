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
  const resolveDataPath = (suffix: string): string | null => {
    const abs = path.resolve(path.join(dir, suffix));
    const root = path.resolve(dir + path.sep);
    if (!abs.startsWith(root)) return null;
    return abs;
  };
  const storage = {
    resolveDataPath,
    resolveDataFile: (suffix: string) => {
      const abs = resolveDataPath(suffix);
      if (!abs || !fs.existsSync(abs)) return null;
      return abs;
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

describe("FilesController.check", () => {
  it("reports existing dataDir file as accessible", async () => {
    const { controller } = setup();
    const result = await controller.check("/api/files/uploads/a.mp4");
    expect(result).toEqual({
      ok: true,
      exists: true,
      path: "/api/files/uploads/a.mp4",
      byteSize: Buffer.from("fake-video").byteLength,
      ext: "mp4",
    });
  });

  it("rejects missing path and path traversal", async () => {
    const { controller } = setup();
    expect(await controller.check("")).toEqual({
      ok: false,
      exists: false,
      code: "missing_path",
      message: "缺少 path 参数",
    });
    expect(await controller.check("/api/files/../secret.txt")).toEqual({
      ok: false,
      exists: false,
      code: "invalid_path",
      message: "路径不合法",
    });
  });

  it("keeps absolute-looking relpath inside dataDir (no host path escape)", async () => {
    const { controller } = setup();
    // path.join keeps this under dataDir; it must not resolve to host /etc/passwd.
    expect(await controller.check("/api/files//etc/passwd")).toEqual({
      ok: false,
      exists: false,
      path: "/api/files//etc/passwd",
      code: "not_found",
      message: "文件不存在或不可访问",
    });
  });

  it("returns not_found for missing in-dataDir file", async () => {
    const { controller } = setup();
    expect(await controller.check("/api/files/uploads/missing.mp4")).toEqual({
      ok: false,
      exists: false,
      path: "/api/files/uploads/missing.mp4",
      code: "not_found",
      message: "文件不存在或不可访问",
    });
  });

  it("returns not_file when path points to a directory", async () => {
    const { controller } = setup();
    fs.mkdirSync(path.join(dir, "uploads", "folder"), { recursive: true });
    expect(await controller.check("/api/files/uploads/folder")).toEqual({
      ok: false,
      exists: false,
      path: "/api/files/uploads/folder",
      code: "not_file",
      message: "路径不是文件",
    });
  });
});

describe("FilesController.upload", () => {
  it("returns 400 envelope when multipart file is missing", async () => {
    const { controller } = setup();
    try {
      await controller.upload(undefined as never, undefined, undefined);
      throw new Error("expected to throw");
    } catch (e: any) {
      expect(e?.getStatus?.()).toBe(400);
      expect(e?.getResponse?.()).toMatchObject({
        statusCode: 400,
        code: "missing_file",
        error: "missing_file",
        message: "multipart field `file` is required",
      });
    }
  });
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
    expect(result).toEqual({ statusCode: 404, code: "not_found", message: "File not found", error: "not_found" });
  });

  it("check rejects relpath that resolves outside dataDir", async () => {
    const storage = {
      resolveDataPath: () => null,
      resolveDataFile: () => null,
    } as unknown as StorageService;
    const controller = new FilesController(storage);

    // No ".." segment; resolveDataPath is the containment authority.
    const result = await controller.check("uploads/escape.mp4");
    expect(result).toEqual({
      ok: false,
      exists: false,
      code: "outside_data_dir",
      message: "仅支持检查服务端数据目录内的文件",
    });
  });
});
