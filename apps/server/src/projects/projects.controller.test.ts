import { NotFoundException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ProjectsController } from "./projects.controller";

function create() {
  const service = {
    list: vi.fn(),
    listVersions: vi.fn(),
    restoreVersion: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const controller = new ProjectsController(service as never);
  return { controller, service };
}

describe("ProjectsController error envelope", () => {
  it("get throws 404 envelope when project is missing", () => {
    const { controller, service } = create();
    service.get.mockReturnValue(undefined);
    try {
      controller.get("missing");
      throw new Error("expected not found");
    } catch (error) {
      expect(error).toBeInstanceOf(NotFoundException);
      const response = (error as NotFoundException).getResponse() as Record<string, unknown>;
      expect(response).toMatchObject({
        code: "not_found",
        error: "not_found",
        message: "Project not found",
      });
      expect((error as NotFoundException).getStatus()).toBe(404);
    }
  });

  it("update throws 404 envelope when project is missing", () => {
    const { controller, service } = create();
    service.update.mockReturnValue(undefined);
    expect(() => controller.update("missing", { title: "x" })).toThrow(NotFoundException);
    try {
      controller.update("missing", { title: "x" });
    } catch (error) {
      const response = (error as NotFoundException).getResponse() as Record<string, unknown>;
      expect(response.code).toBe("not_found");
    }
  });

  it("restoreVersion throws 404 envelope when version is missing", async () => {
    const { controller, service } = create();
    service.restoreVersion.mockResolvedValue(undefined);
    await expect(controller.restoreVersion("p1", "3")).rejects.toBeInstanceOf(NotFoundException);
    try {
      await controller.restoreVersion("p1", "3");
    } catch (error) {
      const response = (error as NotFoundException).getResponse() as Record<string, unknown>;
      expect(response).toMatchObject({
        code: "not_found",
        error: "not_found",
        message: "Project version not found",
      });
    }
  });
});
