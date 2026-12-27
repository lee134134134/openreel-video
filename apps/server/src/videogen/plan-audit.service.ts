import { Injectable, Logger } from "@nestjs/common";
import type { VideogenPlan, VideogenScenePlan } from "@openreel/plugin-sdk";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";

export type PlanAuditStatus = "pass" | "warn" | "fail";

export interface SceneAuditResult {
  index: number;
  status: PlanAuditStatus;
  issues: string[];
  suggestion?: string;
}

export interface PlanAuditReport {
  ok: boolean;
  score: number;
  mode: "rules" | "llm";
  summary: string;
  scenes: SceneAuditResult[];
}

const MULTI_CUT_RE = /(?:切镜|转场到|切换到|分屏|蒙太奇|scene cut|cut to|split screen|montage)/i;
const TEXT_LEAK_RE = /(?:画面中?写着|出现文字|大字标题|字幕条|watermark|logo|powerpoint|infographic)/i;

function spokenRateCharsPerSec(): number {
  const speed = Number(process.env.INDEXTTS2_SPEED);
  const effectiveSpeed = Number.isFinite(speed) && speed > 0 ? Math.max(0.5, Math.min(1.5, speed)) : 0.86;
  return 4.6 * effectiveSpeed;
}

function ruleCheckScene(
  plan: VideogenPlan,
  scene: VideogenScenePlan,
  position: number,
): SceneAuditResult {
  const index = Number.isFinite(Number(scene.index)) ? Number(scene.index) : position;
  const issues: string[] = [];
  const suggestions: string[] = [];
  let severity: PlanAuditStatus = "pass";
  const bump = (next: PlanAuditStatus): void => {
    const rank: Record<PlanAuditStatus, number> = { pass: 0, warn: 1, fail: 2 };
    if (rank[next] > rank[severity]) severity = next;
  };

  const narration = String(scene.narration ?? "").trim();
  const visual = String(scene.visualPrompt ?? "").trim();
  const duration = Number(scene.durationSec);

  if (!narration) {
    issues.push("缺少旁白文案");
    suggestions.push("补全本镜 narration，避免无声段落");
    bump("fail");
  }
  if (!visual && !scene.slide) {
    issues.push("缺少画面描述（visualPrompt）");
    suggestions.push("写明地点、主体、动作、光线与景别");
    bump("fail");
  }
  if (narration && Number.isFinite(duration) && duration > 0) {
    const estRate = spokenRateCharsPerSec();
    const chars = narration.replace(/\s+/g, "").length;
    const rate = chars / duration;
    if (duration >= 1.5 && rate > Math.max(6.8, estRate * 1.85)) {
      issues.push(`旁白偏赶（${chars} 字 / ${duration.toFixed(1)}s ≈ ${rate.toFixed(1)} 字/秒）`);
      suggestions.push(`建议拆镜或将时长延长至 ${(chars / estRate).toFixed(1)}s 左右`);
      bump("warn");
    } else if (duration >= 3.5 && rate < 0.8) {
      issues.push(`旁白过短（${chars} 字 / ${duration.toFixed(1)}s），容易出现空镜/长静音`);
      suggestions.push("缩短时长或补足口播信息");
      bump("warn");
    }
  }
  if (MULTI_CUT_RE.test(visual)) {
    issues.push("单镜画面包含多个切镜/跨场景转折，视频模型易崩坏");
    suggestions.push("拆分为多个独立镜头，每镜只保留一个连续动作");
    bump("warn");
  }
  if (!scene.slide && TEXT_LEAK_RE.test(visual)) {
    issues.push("画面描述包含文字/水印/幻灯片词汇，容易生成乱码字");
    suggestions.push("把文字内容移到 subtitle 字段，画面描述只写视觉场景");
    bump("warn");
  }
  const cast = plan.characters ?? [];
  if (cast.length > 0) {
    const assigned = new Set(scene.characters ?? []);
    const combined = `${narration} ${visual}`;
    for (const character of cast) {
      if (!character.name || !character.id) continue;
      if (combined.includes(character.name) && !assigned.has(character.id)) {
        issues.push(`提到角色「${character.name}」但未绑定 scene.characters（${character.id}），可能换脸`);
        suggestions.push(`在 scene.characters 中加入 "${character.id}" 以复用锚点图`);
        bump("warn");
      }
    }
  }

  return {
    index,
    status: severity,
    issues,
    ...(suggestions.length ? { suggestion: suggestions.join("；") } : {}),
  };
}

/**
 * Pre-flight storyboard audit (Gate 1): runs zero-GPU deterministic checks on
 * every shot, plus an optional free-pool LLM semantic review checking whether
 * each shot's visual matches its narration and the film's continuity bible.
 */
@Injectable()
export class PlanAuditService {
  private readonly logger = new Logger(PlanAuditService.name);

  constructor(private readonly client: OpencodeClient) {}

  async audit(
    plan: VideogenPlan,
    options: { semantic?: boolean } = {},
  ): Promise<PlanAuditReport> {
    const scenes = Array.isArray(plan?.scenes) ? plan.scenes : [];
    if (!scenes.length) {
      return {
        ok: false,
        score: 0,
        mode: "rules",
        summary: "分镜为空，无法通过 Pre-flight 审核",
        scenes: [],
      };
    }
    const results = scenes.map((scene, pos) => ruleCheckScene(plan, scene, pos));
    let mode: "rules" | "llm" = "rules";

    const wantSemantic = options.semantic !== false && process.env.VIDEOGEN_PLAN_AUDIT_LLM !== "0";
    if (wantSemantic && hasOpencodeCredentials(this.client)) {
      try {
        const llmResults = await this.semanticReview(plan);
        mode = "llm";
        const rank: Record<PlanAuditStatus, number> = { pass: 0, warn: 1, fail: 2 };
        for (const item of llmResults) {
          const target = results.find((row) => row.index === item.index);
          if (!target) continue;
          if (rank[item.status] > rank[target.status]) target.status = item.status;
          for (const issue of item.issues) {
            if (!target.issues.includes(issue)) target.issues.push(issue);
          }
          if (item.suggestion) {
            target.suggestion = target.suggestion
              ? `${target.suggestion}；${item.suggestion}`
              : item.suggestion;
          }
        }
      } catch (error) {
        this.logger.warn(`分镜语义审核 LLM 跳过，仅保留规则结果: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      }
    }

    const fails = results.filter((r) => r.status === "fail").length;
    const warns = results.filter((r) => r.status === "warn").length;
    const score = Math.max(0, Math.min(100, Math.round(100 - fails * 25 - warns * 8)));
    const ok = fails === 0;
    const summary = fails > 0
      ? `发现 ${fails} 镜严重问题、${warns} 镜风险提示，建议修正后再渲染`
      : warns > 0
        ? `无严重阻断，但有 ${warns} 镜风险提示可供优化`
        : "全部镜头通过 Pre-flight 审核";

    return { ok, score, mode, summary, scenes: results };
  }

  private async semanticReview(plan: VideogenPlan): Promise<SceneAuditResult[]> {
    const payload = {
      title: plan.options?.title ?? "",
      continuityBible: plan.continuityBible ?? "",
      characters: (plan.characters ?? []).map((c) => ({ id: c.id, name: c.name, appearance: c.appearance })),
      scenes: plan.scenes.slice(0, 40).map((s, pos) => ({
        index: Number.isFinite(Number(s.index)) ? Number(s.index) : pos,
        narration: String(s.narration ?? "").slice(0, 240),
        visualPrompt: String(s.visualPrompt ?? "").slice(0, 320),
        durationSec: s.durationSec,
        characters: s.characters ?? [],
        shotRole: s.shotRole,
      })),
    };
    const res = await this.client.complete({
      model: "",
      maxTokens: 1200,
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "你是电影分镜审核官。逐镜核查：1) visualPrompt 是否与 narration 语义一致（不得文不对画）；2) 相邻镜头地点/时间/光线是否与 continuityBible 冲突；3) 单镜是否只承担一个连续动作。只输出严格 JSON：{scenes:[{index,status:'pass'|'warn'|'fail',issues:[string],suggestion:string}]}，不要 Markdown。",
        },
        { role: "user", content: JSON.stringify(payload) },
      ],
    });
    const match = /\{[\s\S]*\}/.exec(res.content ?? "");
    if (!match) throw new Error("未返回 JSON");
    const parsed = JSON.parse(match[0]) as { scenes?: unknown[] };
    const rows = Array.isArray(parsed.scenes) ? parsed.scenes : [];
    return rows
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry, pos) => {
        const rawStatus = String(entry.status ?? "pass").toLowerCase();
        const status: PlanAuditStatus = rawStatus === "fail" ? "fail" : rawStatus === "warn" ? "warn" : "pass";
        return {
          index: Number.isFinite(Number(entry.index)) ? Number(entry.index) : pos,
          status,
          issues: Array.isArray(entry.issues) ? entry.issues.map((v) => String(v).trim()).filter(Boolean).slice(0, 5) : [],
          suggestion: entry.suggestion ? String(entry.suggestion).slice(0, 200) : undefined,
        };
      });
  }
}
