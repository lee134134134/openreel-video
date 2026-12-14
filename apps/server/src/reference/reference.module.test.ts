import { describe, expect, it, vi } from "vitest";
import type { ServerAgentTool, ToolRegistry } from "../llm/tool-registry.service";
import { ReferenceModule } from "./reference.module";

function setup(): { tools: ServerAgentTool[]; service: Record<string, ReturnType<typeof vi.fn>> } {
  const tools: ServerAgentTool[] = [];
  const service = {
    list: vi.fn(() => [{ id: "a" }]),
    analyze: vi.fn(async () => ({ id: "a" })),
    remixPlan: vi.fn(async () => ({ options: {}, scenes: [] })),
  };
  const registry = { register: (tool: ServerAgentTool) => tools.push(tool) } as unknown as ToolRegistry;
  const module = new ReferenceModule(registry, service as never);
  module.onModuleInit();
  return { tools, service };
}

describe("ReferenceModule agent tools", () => {
  it("registers search/analyze/remix as read-only tools", () => {
    const { tools } = setup();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_reference_library",
      "analyze_reference",
      "remix_reference_plan",
    ]);
  });

  it("forwards arguments to the service", async () => {
    const { tools, service } = setup();
    const ctx = { sessionId: "s" };
    await tools[0].execute({ query: "运镜" }, ctx);
    expect(service.list).toHaveBeenCalledWith("运镜");
    await tools[1].execute({ title: "t", text: "原文", tags: ["a"] }, ctx);
    expect(service.analyze).toHaveBeenCalledWith({ title: "t", text: "原文", videoPath: undefined, tags: ["a"] });
    await tools[2].execute({ analysisId: "a", topic: "新主题", aspectRatio: "9:16" }, ctx);
    expect(service.remixPlan).toHaveBeenCalledWith({
      analysisId: "a",
      topic: "新主题",
      title: undefined,
      sceneCount: undefined,
      aspectRatio: "9:16",
    });
  });
});
