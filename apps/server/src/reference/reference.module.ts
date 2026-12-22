import { Module, type OnModuleInit } from "@nestjs/common";
import type { SkillInput } from "@openreel/plugin-sdk";
import { LlmModule } from "../llm/llm.module";
import { ToolRegistry } from "../llm/tool-registry.service";
import { VideogenModule } from "../videogen/videogen.module";
import { ReferenceController } from "./reference.controller";
import { ReferenceService } from "./reference.service";

/**
 * 爆款复刻（原「参考拆解」）：参考片/文案 → 结构化节奏骨架入库 → 可检索 →
 * 以新主题复用 videogen 生产管线出片。
 *
 * The agent gets the read-only parts (search / analyze / plan a remix); queuing
 * a job stays an explicit user action through the controller.
 */
@Module({
  imports: [LlmModule, VideogenModule],
  controllers: [ReferenceController],
  providers: [ReferenceService],
  exports: [ReferenceService],
})
export class ReferenceModule implements OnModuleInit {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly reference: ReferenceService,
  ) {}

  onModuleInit(): void {
    this.tools.register({
      name: "search_reference_library",
      description: "检索爆款复刻库（原参考拆解）：按标题/标签/摘要查找已入库的爆款拆解（分镜节奏、运镜、留存手法与复刻公式）",
      parameters: { type: "object", properties: { query: { type: "string", description: "关键词；留空返回最近的记录" } } },
      execute: async (args) => this.reference.list(args.query ? String(args.query) : undefined),
    });
    this.tools.register({
      name: "analyze_reference",
      description: "拆解一段爆款文案/转写或参考视频（钩子、节奏、运镜、声音、留存、CTA 与复刻公式），并写入爆款复刻库",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          text: { type: "string", description: "参考文案/字幕/转写" },
          videoPath: { type: "string", description: "本地参考视频路径（可选）" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
      execute: async (args) => this.reference.analyze({
        title: args.title ? String(args.title) : undefined,
        text: args.text ? String(args.text) : undefined,
        videoPath: args.videoPath ? String(args.videoPath) : undefined,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        skills: Array.isArray(args.skills) ? (args.skills as SkillInput[]) : undefined,
      }),
    });
    this.tools.register({
      name: "remix_reference_plan",
      description: "以一条爆款复刻拆解记录为节奏骨架，为新主题生成复刻分镜计划（只返回计划，不创建渲染任务）",
      parameters: {
        type: "object",
        properties: {
          analysisId: { type: "string" },
          topic: { type: "string" },
          title: { type: "string" },
          sceneCount: { type: "number" },
          aspectRatio: { type: "string", enum: ["16:9", "9:16", "1:1", "4:5"] },
        },
        required: ["analysisId", "topic"],
      },
      execute: async (args) => this.reference.remixPlan({
        analysisId: String(args.analysisId ?? ""),
        topic: String(args.topic ?? ""),
        title: args.title ? String(args.title) : undefined,
        sceneCount: Number.isFinite(Number(args.sceneCount)) ? Number(args.sceneCount) : undefined,
        aspectRatio: ["16:9", "9:16", "1:1", "4:5"].includes(String(args.aspectRatio))
          ? (String(args.aspectRatio) as "16:9" | "9:16" | "1:1" | "4:5")
          : undefined,
        skills: Array.isArray(args.skills) ? (args.skills as SkillInput[]) : undefined,
      }),
    });
  }
}
