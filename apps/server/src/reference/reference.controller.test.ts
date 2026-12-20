import { describe, expect, it, vi } from "vitest";
import { NotFoundException } from "@nestjs/common";
import { ReferenceController } from "./reference.controller";
import type { ReferenceService } from "./reference.service";

function setup(overrides: Partial<Record<keyof ReferenceService, unknown>> = {}) {
  const service = {
    list: vi.fn(async () => [{ id: "a" }]),
    get: vi.fn(async () => ({ id: "a" })),
    remove: vi.fn(async () => true),
    analyze: vi.fn(),
    remixPlan: vi.fn(),
    remixJob: vi.fn(),
    ...overrides,
  };
  return { controller: new ReferenceController(service as unknown as ReferenceService), service };
}

describe("ReferenceController", () => {
  it("awaits the service list so items serializes as an array", async () => {
    const { controller } = setup();
    await expect(controller.list("运镜")).resolves.toEqual({ ok: true, items: [{ id: "a" }] });
  });

  it("throws NotFound when an awaited get misses", async () => {
    const { controller } = setup({ get: vi.fn(async () => null) });
    await expect(controller.get("missing")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("throws NotFound when an awaited delete misses", async () => {
    const { controller } = setup({ remove: vi.fn(async () => false) });
    await expect(controller.remove("missing")).rejects.toBeInstanceOf(NotFoundException);
  });
});
