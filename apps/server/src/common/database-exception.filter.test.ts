import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { DatabaseExceptionFilter } from "./database-exception.filter";

function makeHost() {
  const body = { value: undefined as unknown };
  const status = { value: 0 };
  const response = {
    status(code: number) {
      status.value = code;
      return this;
    },
    json(payload: unknown) {
      body.value = payload;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { host, body, status, response };
}

describe("DatabaseExceptionFilter", () => {
  it("normalizes HttpException to include code/message while preserving fields", () => {
    const filter = new DatabaseExceptionFilter({} as never);
    const { host, body, status } = makeHost();

    filter.catch(new NotFoundException({ code: "not_found", message: "missing", error: "not_found", extra: "x" }), host);

    expect(status.value).toBe(404);
    expect(body.value).toMatchObject({
      statusCode: 404,
      code: "not_found",
      message: "missing",
      error: "not_found",
      extra: "x",
    });
  });

  it("fills code when HttpException has no code", () => {
    const filter = new DatabaseExceptionFilter({} as never);
    const { host, body, status } = makeHost();

    filter.catch(new BadRequestException("bad"), host);

    expect(status.value).toBe(400);
    const b = body.value as Record<string, unknown>;
    expect(b.statusCode).toBe(400);
    expect(b.message).toBe("bad");
    expect(typeof b.code).toBe("string");
    expect(typeof b.error).toBe("string");
  });

  it("maps database unavailable errors to 503 envelope", () => {
    const filter = new DatabaseExceptionFilter({} as never);
    const { host, body, status } = makeHost();
    const err = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });

    filter.catch(err, host);

    expect(status.value).toBe(503);
    expect(body.value).toMatchObject({
      statusCode: 503,
      code: "database_unavailable",
      error: "database_unavailable",
    });
  });

  it("preserves validation message arrays", () => {
    const filter = new DatabaseExceptionFilter({} as never);
    const { host, body, status } = makeHost();

    filter.catch(new BadRequestException({ message: ["a is required", "b must be string"], error: "Bad Request", statusCode: 400 }), host);

    expect(status.value).toBe(400);
    const b = body.value as Record<string, unknown>;
    expect(b.code).toBe("Bad Request");
    expect(b.message).toEqual(["a is required", "b must be string"]);
  });

  it("normalizes common HTTP error statuses to envelope (401/403/404/409/422/500)", () => {
    const cases: Array<{ err: HttpException; status: number }> = [
      { err: new UnauthorizedException("no auth"), status: 401 },
      { err: new ForbiddenException("no access"), status: 403 },
      { err: new NotFoundException("missing"), status: 404 },
      { err: new ConflictException({ code: "version_conflict", message: "conflict", error: "version_conflict" }), status: 409 },
      { err: new UnprocessableEntityException("bad input"), status: 422 },
      { err: new InternalServerErrorException("boom"), status: 500 },
    ];
    for (const c of cases) {
      const filter = new DatabaseExceptionFilter({} as never);
      const { host, body, status } = makeHost();
      filter.catch(c.err, host);
      expect(status.value).toBe(c.status);
      const b = body.value as Record<string, unknown>;
      expect(b.statusCode).toBe(c.status);
      expect(typeof b.code).toBe("string");
      expect(b.message).toBeTruthy();
      expect(typeof b.error).toBe("string");
    }
  });
});
