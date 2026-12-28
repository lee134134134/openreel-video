import { BadRequestException, Controller, Get, Post, Delete, Param, Query, Req, Res, UploadedFile, UseInterceptors, Body, NotFoundException, StreamableFile } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import * as fs from "node:fs";
import * as path from "node:path";
import { StorageService } from "./storage.service";

@Controller()
export class FilesController {
  constructor(private readonly storage: StorageService) {}

  /** Multipart upload (video/image/audio). Returns { id, path(kind), url } . */
  @Post("uploads")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 8 * 1024 * 1024 * 1024 } }))
  async upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body("kind") kind: string | undefined,
    @Body("filename") filename: string | undefined,
  ): Promise<unknown> {
    if (!file) {
      throw new BadRequestException({
        statusCode: 400,
        code: "missing_file",
        message: "multipart field `file` is required",
        error: "missing_file",
      });
    }
    const dir = this.storage.uploadDir();
    this.storage.ensureDir(dir);
    const safeName = (filename || file.originalname || "media.bin").replace(/[^\w.\- ]+/g, "_");
    const abs = path.join(dir, `${Date.now()}-${safeName}`);
    fs.writeFileSync(abs, file.buffer);
    const row = await this.storage.register(abs, safeName, kind || "media", file.size);
    return {
      id: row.id,
      filename: row.filename,
      kind: row.kind,
      byteSize: row.byteSize,
      createdAt: row.createdAt,
      url: `/api/files/uploads/${path.basename(abs)}`,
    };
  }

  /** Registry of uploaded/generated media stored in PostgreSQL. */
  @Get("uploads")
  async list(@Query("kind") kind?: string): Promise<unknown> {
    return (await this.storage.list(kind)).map((row) => ({
      id: row.id,
      filename: row.filename,
      kind: row.kind,
      byteSize: row.byteSize,
      createdAt: row.createdAt,
      url: `/api/files/uploads/${encodeURIComponent(path.basename(row.path))}`,
    }));
  }

  /** Remove a registry entry and its file (e.g. an unsaved TTS draft). */
  @Delete("uploads/:id")
  async remove(@Param("id") id: string): Promise<unknown> {
    const row = await this.storage.remove(id);
    return { ok: true, id: row.id, filename: row.filename };
  }

  /**
   * Server-side accessibility probe for a data-dir file URL/path.
   * Accepts `/api/files/<relpath>` or `<relpath>` under dataDir.
   * Never reads arbitrary host paths.
   */
  @Get("uploads/check")
  async check(@Query("path") filePath?: string): Promise<unknown> {
    const raw = String(filePath ?? "").trim();
    if (!raw) {
      return { ok: false, exists: false, code: "missing_path", message: "缺少 path 参数" };
    }
    if (raw.includes("..")) {
      return { ok: false, exists: false, code: "invalid_path", message: "路径不合法" };
    }
    const suffix = raw.startsWith("/api/files/")
      ? raw.slice("/api/files/".length)
      : raw.replace(/^\/+/, "");
    const rel = decodeURIComponent(suffix.split("?")[0]);
    const abs = this.storage.resolveDataPath(rel);
    if (!abs) {
      return { ok: false, exists: false, code: "outside_data_dir", message: "仅支持检查服务端数据目录内的文件" };
    }
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) {
        return { ok: false, exists: false, path: `/api/files/${suffix.split("?")[0]}`, code: "not_file", message: "路径不是文件" };
      }
      return {
        ok: true,
        exists: true,
        path: `/api/files/${suffix.split("?")[0]}`,
        byteSize: stat.size,
        ext: path.extname(abs).slice(1).toLowerCase(),
      };
    } catch {
      return { ok: false, exists: false, path: `/api/files/${suffix.split("?")[0]}`, code: "not_found", message: "文件不存在或不可访问" };
    }
  }

  /** Serve generated/uploaded files: /api/files/<relpath-under-dataDir> */
  @Get("files/*")
  async serve(
    @Param() params: Record<string, string>,
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile | unknown> {
    // Wildcard param shapes differ per express router: NestJS v11 auto-converts
    // "files/*" into "files/{*path}", renaming the param from "0" to "path".
    // Recover the suffix straight from the request URL so media URLs keep
    // serving regardless of framework param naming.
    const fromUrl = String(request.originalUrl ?? request.url ?? "");
    const urlSuffix = fromUrl.includes("/api/files/")
      ? fromUrl.split("/api/files/")[1] ?? ""
      : "";
    const paramRaw = (params as Record<string, unknown>)["path"] ?? (params as Record<string, unknown>)["0"];
    const paramSuffix =
      typeof paramRaw === "string"
        ? paramRaw
        : Array.isArray(paramRaw)
          ? paramRaw.join("/")
          : "";
    const suffix = decodeURIComponent((urlSuffix || paramSuffix).split("?")[0]);
    const abs = this.storage.resolveDataFile(suffix);
    if (!abs) {
      res.status(404);
      return { statusCode: 404, code: "not_found", message: "File not found", error: "not_found" };
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      res.status(404);
      return { statusCode: 404, code: "not_found", message: "File not found", error: "not_found" };
    }
    const ext = path.extname(abs).slice(1).toLowerCase();
    const mime: Record<string, string> = {
      mp4: "video/mp4",
      webm: "video/webm",
      mov: "video/quicktime",
      wav: "audio/wav",
      mp3: "audio/mpeg",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      json: "application/json",
      txt: "text/plain",
      srt: "text/plain",
      vtt: "text/vtt",
    };
    res.set({
      "Content-Type": mime[ext] || "application/octet-stream",
      "Content-Length": String(stat.size),
      "Cache-Control": "public, max-age=3600",
      "Accept-Ranges": "bytes",
      // The editor page is served with COEP: require-corp (vite dev headers);
      // without this the browser blocks every cross-origin media request.
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    const stream = fs.createReadStream(abs);
    return new StreamableFile(stream);
  }
}
