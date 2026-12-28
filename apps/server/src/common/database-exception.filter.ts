import { ArgumentsHost, Catch, HttpException, Logger } from "@nestjs/common";
import { BaseExceptionFilter } from "@nestjs/core";
import type { Response } from "express";

/**
 * PostgreSQL/network failures currently surface as an opaque
 * `500 Internal server error` from Nest, which makes a misconfigured
 * DATABASE_URL look like a broken TTS feature. Map them to a 503 with an
 * actionable message; every other exception keeps Nest's default handling.
 */
const DB_AUTH_CODES = new Set(["28P01", "28000"]);
const DB_UNAVAILABLE_CODES = new Set([
  "3D000", // database does not exist
  "57P01", // admin shutdown
  "57P02", // crash shutdown
  "57P03", // cannot connect now
  "53300", // too many connections
  "08000", // connection exception
  "08001", // unable to establish connection
  "08003", // connection does not exist
  "08004", // connection rejected
  "08006", // connection failure
  "08007", // transaction resolution unknown
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "EPIPE",
]);

function errorCode(error: unknown): string {
  const err = error as { code?: unknown; cause?: { code?: unknown } };
  return String(err?.code ?? err?.cause?.code ?? "");
}

function isDatabaseUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  return DB_AUTH_CODES.has(code) || DB_UNAVAILABLE_CODES.has(code) || NETWORK_CODES.has(code);
}

@Catch()
export class DatabaseExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(DatabaseExceptionFilter.name);

  override catch(exception: unknown, host: ArgumentsHost): void {
    if (isDatabaseUnavailable(exception)) {
      const message = String((exception as { message?: unknown })?.message ?? exception);
      this.logger.error(`数据库不可用: ${message}`);
      const response = host.switchToHttp().getResponse<Response>();
      response.status(503).json({
        statusCode: 503,
        code: "database_unavailable",
        message:
          "数据库不可用：请确认 PostgreSQL 已启动，且 DATABASE_URL 指向正确的端口（本机 5432 可能被其他项目占用）",
        error: "database_unavailable",
      });
      return;
    }

    // P0.7: normalize HTTP exceptions to a stable envelope while preserving
    // existing fields (`statusCode/message/error` and any domain payload).
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      const body = typeof res === "string"
        ? { message: res, error: res }
        : (res && typeof res === "object" ? (res as Record<string, unknown>) : { message: String(res) });
      const code = typeof body.code === "string"
        ? body.code
        : typeof body.error === "string"
          ? body.error
          : `http_${status}`;
      const message = body.message ?? exception.message;
      host.switchToHttp().getResponse<Response>().status(status).json({
        statusCode: status,
        ...body,
        code,
        message,
        error: typeof body.error === "string" ? body.error : code,
      });
      return;
    }

    // `super.catch(...)` trips the Promise.catch lint rule; call the base
    // prototype method explicitly to keep the inherited Nest handling.
    BaseExceptionFilter.prototype.catch.call(this, exception, host);
  }
}
