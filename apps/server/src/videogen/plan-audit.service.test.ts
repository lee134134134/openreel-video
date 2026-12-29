import { describe, expect, it, vi } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import type { OpencodeClient } from "../llm/opencode.client";
import { PlanAuditService } from "./plan-audit.service";

describe("PlanAuditService", () => {
  it("flags missing character bindings, multi-cut overload, text leaks, and rushed narration", async () => {
    const plan: VideogenPlan = {
      options: { title: "测试", aspectRatio: "16:9", fps: 24, resolution: 480 },
      characters: [{ id: "lin", name: "林先生", appearance: "wears navy jacket" }],
      scenes: [
        {
          index: 0,
          narration: "林先生走进会议室开始部署新系统，然后立刻向大家展示了全部性能指标和成本对比结果。",
          visualPrompt: "林先生在办公室，突然切镜到海边，画面中写着大字标题",
          durationSec: 2,
        },
        {
          index: 1,
          narration: "大家好。",
          visualPrompt: "Close-up of Lin smiling in a meeting room, natural light",
          durationSec: 3,
          characters: ["lin"],
        },
      ],
      estimatedDurationSec: 5,
    };

    const service = new PlanAuditService({} as OpencodeClient);
    const report = await service.audit(plan, { semantic: false });

    expect(report.mode).toBe("rules");
    expect(report.scenes[0]?.status).toBe("warn");
    const joined = report.scenes[0]?.issues.join(" | ") ?? "";
    expect(joined).toContain("林先生");
    expect(joined).toContain("切镜");
    expect(joined).toContain("文字");
    expect(joined).toContain("偏赶");
    expect(report.scenes[1]?.status).toBe("pass");
  });

  it("merges LLM semantic mismatch findings and marks fail", async () => {
    const llm = {
      config: { apiKey: "test", baseUrl: "https://opencode.ai/inference/openai/v1" },
      complete: vi.fn(async () => ({
        content: JSON.stringify({
          scenes: [
            { index: 0, status: "fail", issues: ["文不对画：台词讲代码部署，画面写海边散步"], suggestion: "改为工程师操作服务器终端画面" },
          ],
        }),
      })),
    } as unknown as OpencodeClient;

    const plan: VideogenPlan = {
      options: { title: "语义测试", aspectRatio: "16:9", fps: 24, resolution: 480 },
      scenes: [{ index: 0, narration: "今天我们讲代码部署。", visualPrompt: "Sunny beach walk", durationSec: 4 }],
      estimatedDurationSec: 4,
    };

    const report = await new PlanAuditService(llm).audit(plan);
    expect(report.mode).toBe("llm");
    expect(report.ok).toBe(false);
    expect(report.scenes[0]?.status).toBe("fail");
    expect(report.scenes[0]?.issues.join(" ")).toContain("文不对画");
  });
});
