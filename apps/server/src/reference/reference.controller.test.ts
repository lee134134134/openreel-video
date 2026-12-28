import { NotFoundException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ReferenceController } from "./reference.controller";

describe("ReferenceController", () => {
  it("get throws not_found envelope when analysis is missing", async () => {
    const controller = new ReferenceController({
      get: vi.fn().mockResolvedValue(null),
    } as any);

    await expect(controller.get("missing")).rejects.toMatchObject({
      constructor: NotFoundException,
      response: {
        code: "not_found",
        error: "not_found",
        message: "爆款复刻记录不存在: missing",
      },
      status: 404,
    });
  });

  it("remove throws not_found envelope when record is missing", async () => {
    const controller = new ReferenceController({
      remove: vi.fn().mockResolvedValue(false),
    } as any);

    await expect(controller.remove("missing")).rejects.toMatchObject({
      constructor: NotFoundException,
      response: {
        code: "not_found",
        error: "not_found",
        message: "爆款复刻记录不存在: missing",
      },
      status: 404,
    });
  });
});
