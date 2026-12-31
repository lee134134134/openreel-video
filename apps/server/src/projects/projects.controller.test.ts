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

function fakeResponse() {
  const headers = new Map<string, string>();
  return {
    headers,
    setHeader: vi.fn((name: string, value: string) => headers.set(name.toLowerCase(), String(value))),
    send: vi.fn((body: string) => body),
  };
}

const edlProjectData = JSON.stringify({
  version: "1.2.0",
  project: {
    name: "演示项目",
    settings: { width: 1920, height: 1080, frameRate: 24, sampleRate: 48000, channels: 2 },
    mediaLibrary: {
      items: [{ id: "m1", name: "Shot A", type: "video", metadata: {}, fileHandle: null, blob: null, thumbnailUrl: null, waveformData: null }],
    },
    timeline: {
      tracks: [
        {
          id: "v1", type: "video", name: "V1", locked: false, hidden: false, muted: false, solo: false,
          clips: [{ id: "c1", mediaId: "m1", trackId: "v1", startTime: 0, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects: [], keyframes: [], volume: 1, transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0, y: 0 }, opacity: 1 } }],
          transitions: [],
        },
      ],
      subtitles: [],
      duration: 4,
      markers: [],
    },
  },
});

describe("ProjectsController EDL export", () => {
  it("streams a CMX3600 EDL with attachment headers", async () => {
    const { controller, service } = create();
    service.get.mockResolvedValue({ id: "p1", title: "演示项目", data: edlProjectData });
    const res = fakeResponse();
    await controller.exportEdl("p1", res as never);
    expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "application/x-edl; charset=utf-8");
    expect(res.setHeader).toHaveBeenCalledWith("Content-Disposition", 'attachment; filename="演示项目.edl"');
    expect(res.setHeader).toHaveBeenCalledWith("X-Edl-Events", "1");
    const body = res.send.mock.calls[0][0] as string;
    expect(body).toContain("TITLE: 演示项目");
    expect(body).toContain("FCM: NON-DROP FRAME");
    expect(body).toContain("* FROM CLIP NAME: Shot A");
    expect(body).not.toContain("undefined");
  });

  it("raises the 404 envelope for unknown projects", async () => {
    const { controller, service } = create();
    service.get.mockResolvedValue(null);
    const res = fakeResponse();
    await expect(controller.exportEdl("missing", res as never)).rejects.toBeInstanceOf(NotFoundException);
    expect(res.send).not.toHaveBeenCalled();
  });

  it("raises 404 for stored data that is not JSON", async () => {
    const { controller, service } = create();
    service.get.mockResolvedValue({ id: "p1", title: "broken", data: "{not json" });
    const res = fakeResponse();
    await expect(controller.exportEdl("p1", res as never)).rejects.toMatchObject({
      response: { code: "invalid_project_data" },
    });
    expect(res.send).not.toHaveBeenCalled();
  });
});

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
