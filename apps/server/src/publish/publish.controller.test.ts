import { BadRequestException, NotFoundException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { PublishController } from "./publish.module";

describe("PublishController error envelopes", () => {
  it("metrics throws 404 envelope when record is missing", async () => {
    const controller = new PublishController(
      { list: () => [], has: () => false } as any,
      { getRecord: vi.fn().mockResolvedValue(null) } as any,
      { mergedCredentials: vi.fn() } as any,
    );

    try {
      await controller.metrics("missing");
      throw new Error("expected NotFoundException");
    } catch (e) {
      expect(e).toBeInstanceOf(NotFoundException);
      const err = e as NotFoundException;
      expect(err.getStatus()).toBe(404);
      expect(err.getResponse()).toMatchObject({
        code: "not_found",
        error: "not_found",
        message: "Publish record not found",
      });
    }
  });

  it("credentials throws 400 envelope for unknown connector", async () => {
    const controller = new PublishController(
      { list: () => [], has: () => false } as any,
      { ensureNotLocked: vi.fn(), setCredentials: vi.fn() } as any,
      {} as any,
    );

    try {
      await controller.credentials("bad", {});
      throw new Error("expected BadRequestException");
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const err = e as BadRequestException;
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse()).toMatchObject({
        code: "unknown_connector",
        error: "unknown_connector",
      });
    }
  });
});
