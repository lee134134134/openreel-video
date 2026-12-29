import { Injectable } from "@nestjs/common";
import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { StringOutputParser } from "@langchain/core/output_parsers";
import type { LlmChatMessage } from "@openreel/plugin-sdk";
import { diag, type DiagnosticEvent } from "../common/diagnostics";
import { OpencodeClient } from "../llm/opencode.client";
import { isFreeModel, isOpenCodeBaseUrl } from "../llm/opencode-free-models";
import { SettingsService } from "../config/settings.module";

export interface StoryboardScene {
  id: string;
  title: string;
  narration: string;
  visualPrompt: string;
  durationSec: number;
  keywords: string[];
  suggestedMediaIds?: string[];
}

export interface MaterialMatch {
  sceneId: string;
  mediaId: string;
  score: number;
  reason: string;
}

export interface AutoTrackClip {
  trackType: "video" | "audio" | "subtitle" | "voiceover";
  mediaId?: string;
  sceneId?: string;
  startSec: number;
  durationSec: number;
  label: string;
}

export interface SelfCheckReport {
  ok: boolean;
  issues: string[];
  warnings: string[];
  stats: {
    sceneCount: number;
    matchedScenes: number;
    unmatchedScenes: number;
    totalDurationSec: number;
    hasNarration: boolean;
    hasVisualPlan: boolean;
  };
}

export interface OrchestrationInput {
  brief: string;
  targetDurationSec?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1";
  style?: string;
  availableMedia?: Array<{ id: string; name: string; type: string; durationSec?: number; tags?: string[] }>;
}

export interface OrchestrationResult {
  script: string;
  storyboard: StoryboardScene[];
  matches: MaterialMatch[];
  tracks: AutoTrackClip[];
  report: SelfCheckReport;
  diagnostics: DiagnosticEvent[];
}

function safeJsonParse<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function isAllowedFreeOpenCodeRoute(baseUrl: string, model: string): boolean {
  return isOpenCodeBaseUrl(baseUrl) && isFreeModel(model);
}

@Injectable()
export class OrchestrationService {
  constructor(
    private readonly llm: OpencodeClient,
    private readonly settings: SettingsService,
  ) {}

  private buildLangChainModel(): ChatOpenAI | null {
    const cfg = this.settings.settings.opencode;
    const apiKey = cfg.apiKey || process.env.OPENCODE_API_KEY;
    if (!apiKey) return null;
    const baseURL = cfg.baseUrl || process.env.OPENCODE_BASE_URL || "https://opencode.ai/inference/go/openai/v1";
    const model = this.llm.activeModel || cfg.model || "deepseek-v4.1-flash-free";
    if (!isAllowedFreeOpenCodeRoute(baseURL, model)) return null;
    return new ChatOpenAI({
      apiKey,
      model,
      temperature: 0.4,
      configuration: { baseURL },
    });
  }

  async run(input: OrchestrationInput): Promise<OrchestrationResult> {
    const diagnostics: DiagnosticEvent[] = [];
    const storyboard = await this.generateStoryboard(input);
    diagnostics.push(diag("info", "storyboard.ready", `生成 ${storyboard.length} 个分镜`, "storyboard"));
    const script = storyboard.map((s, i) => `## ${i + 1}. ${s.title}\n${s.narration}`).join("\n\n");
    const matches = this.matchMaterials(storyboard, input.availableMedia ?? []);
    diagnostics.push(diag(matches.length ? "info" : "warn", "materials.matched", `匹配 ${matches.length}/${storyboard.length} 个场景素材`, "matching"));
    const tracks = this.buildTracks(storyboard, matches);
    diagnostics.push(diag("info", "tracks.built", `生成 ${tracks.length} 个轨道片段`, "tracks"));
    const report = this.selfCheck(storyboard, matches, tracks);
    for (const issue of report.issues) diagnostics.push(diag("error", "selfcheck.issue", issue, "selfcheck"));
    for (const warning of report.warnings) diagnostics.push(diag("warn", "selfcheck.warning", warning, "selfcheck"));
    return { script, storyboard, matches, tracks, report, diagnostics };
  }

  async generateStoryboard(input: OrchestrationInput): Promise<StoryboardScene[]> {
    // No 300s or 12-shot product cap. The target duration is a hint for the
    // model; the actual shot count follows the script it writes.
    const targetDuration = Math.max(15, input.targetDurationSec ?? 60);
    const sceneCount = Math.max(1, Math.round(targetDuration / 8));

    // F1/F2: LangChain.js chain for script/storyboard generation
    const lcModel = this.buildLangChainModel();
    if (lcModel) {
      try {
        const prompt = ChatPromptTemplate.fromMessages([
          ["system", "你是本地视频编排助手。只输出 JSON，不要解释。"],
          ["human", [
            "请为以下需求生成视频分镜脚本。",
            "brief: {brief}",
            "targetDurationSec: {targetDuration}",
            "sceneCount: {sceneCount}",
            "aspectRatio: {aspectRatio}",
            "style: {style}",
            '输出格式：{{"scenes":[{{"id":"scene-1","title":"...","narration":"...","visualPrompt":"...","durationSec":8,"keywords":["..."]}}]}}',
          ].join("\n")],
        ]);
        const chain = prompt.pipe(lcModel).pipe(new StringOutputParser());
        const content = await chain.invoke({
          brief: input.brief,
          targetDuration: String(targetDuration),
          sceneCount: String(sceneCount),
          aspectRatio: input.aspectRatio ?? "16:9",
          style: input.style ?? "cinematic",
        });
        const parsed = safeJsonParse<{ scenes?: StoryboardScene[] }>(content || "");
        const normalized = this.normalizeScenes(parsed?.scenes, input, targetDuration, sceneCount);
        if (normalized.length > 0) return normalized;
      } catch {
        // fallback to direct LLM client
      }
    }

    // Fallback: existing OpencodeClient
    try {
      const messages: LlmChatMessage[] = [
        { role: "system", content: "你是本地视频编排助手。只输出 JSON，不要解释。" },
        { role: "user", content: `请为以下需求生成视频分镜脚本。\nbrief: ${input.brief}\ntargetDurationSec: ${targetDuration}\nsceneCount: ${sceneCount}\naspectRatio: ${input.aspectRatio ?? "16:9"}\nstyle: ${input.style ?? "cinematic"}\n输出格式：{"scenes":[{"id":"scene-1","title":"...","narration":"...","visualPrompt":"...","durationSec":8,"keywords":["..."]}]}` },
      ];
      const result = await this.llm.complete({ model: this.llm.activeModel, messages, temperature: 0.4 });
      const parsed = safeJsonParse<{ scenes?: StoryboardScene[] }>(result.content || "");
      const normalized = this.normalizeScenes(parsed?.scenes, input, targetDuration, sceneCount);
      if (normalized.length > 0) return normalized;
    } catch {
      // deterministic fallback
    }

    return Array.from({ length: sceneCount }, (_, i) => {
      const t = i + 1;
      return {
        id: `scene-${t}`,
        title: `场景 ${t}`,
        narration: `${input.brief} - 第 ${t} 段`,
        visualPrompt: `${input.brief}, scene ${t}, ${input.style ?? "cinematic"}, ${input.aspectRatio ?? "16:9"}`,
        durationSec: Math.max(2, Math.round(targetDuration / sceneCount)),
        keywords: input.brief.split(/\s+/).filter(Boolean).slice(0, 5),
      };
    });
  }

  private normalizeScenes(
    scenes: StoryboardScene[] | undefined,
    input: OrchestrationInput,
    targetDuration: number,
    sceneCount: number,
  ): StoryboardScene[] {
    if (!Array.isArray(scenes)) return [];
    return scenes
      .filter((s) => s && typeof s.title === "string")
      .map((s, i) => ({
        id: String(s.id || `scene-${i + 1}`),
        title: String(s.title || `场景 ${i + 1}`),
        narration: String(s.narration || s.title || ""),
        visualPrompt: String(s.visualPrompt || s.narration || s.title || ""),
        durationSec: Math.max(2, Number(s.durationSec) || Math.round(targetDuration / sceneCount)),
        keywords: Array.isArray(s.keywords) ? s.keywords.map(String).slice(0, 8) : [],
      }));
  }

  matchMaterials(
    storyboard: StoryboardScene[],
    media: Array<{ id: string; name: string; type: string; durationSec?: number; tags?: string[] }>,
  ): MaterialMatch[] {
    const matches: MaterialMatch[] = [];
    for (const scene of storyboard) {
      const haystack = [...scene.keywords, scene.title, scene.narration].join(" ").toLowerCase();
      let best: MaterialMatch | null = null;
      for (const item of media) {
        const name = item.name.toLowerCase();
        const tags = (item.tags ?? []).join(" ").toLowerCase();
        let score = 0;
        for (const kw of scene.keywords) {
          const k = kw.toLowerCase();
          if (!k) continue;
          if (name.includes(k)) score += 2;
          if (tags.includes(k)) score += 1.5;
          if (haystack.includes(k) && (name.includes(k) || tags.includes(k))) score += 0.5;
        }
        if (item.type === "video") score += 0.2;
        if (score > 0 && (!best || score > best.score)) {
          best = { sceneId: scene.id, mediaId: item.id, score, reason: `关键词匹配 score=${score.toFixed(2)}` };
        }
      }
      if (best) matches.push(best);
    }
    return matches;
  }

  buildTracks(storyboard: StoryboardScene[], matches: MaterialMatch[]): AutoTrackClip[] {
    const tracks: AutoTrackClip[] = [];
    let cursor = 0;
    for (const scene of storyboard) {
      const match = matches.find((m) => m.sceneId === scene.id);
      tracks.push({ trackType: "video", mediaId: match?.mediaId, sceneId: scene.id, startSec: cursor, durationSec: scene.durationSec, label: scene.title });
      tracks.push({ trackType: "subtitle", sceneId: scene.id, startSec: cursor, durationSec: scene.durationSec, label: scene.narration.slice(0, 40) });
      tracks.push({ trackType: "voiceover", sceneId: scene.id, startSec: cursor, durationSec: scene.durationSec, label: `配音:${scene.title}` });
      cursor += scene.durationSec;
    }
    return tracks;
  }

  selfCheck(storyboard: StoryboardScene[], matches: MaterialMatch[], tracks: AutoTrackClip[]): SelfCheckReport {
    const issues: string[] = [];
    const warnings: string[] = [];
    const matchedSceneIds = new Set(matches.map((m) => m.sceneId));
    const unmatchedScenes = storyboard.filter((s) => !matchedSceneIds.has(s.id)).length;
    const totalDurationSec = storyboard.reduce((sum, s) => sum + s.durationSec, 0);
    const hasNarration = storyboard.every((s) => s.narration.trim().length > 0);
    const hasVisualPlan = storyboard.every((s) => s.visualPrompt.trim().length > 0);
    if (storyboard.length === 0) issues.push("分镜为空");
    if (!hasNarration) issues.push("存在缺少旁白的场景");
    if (!hasVisualPlan) issues.push("存在缺少视觉提示词的场景");
    if (unmatchedScenes > 0) warnings.push(`${unmatchedScenes} 个场景未匹配到素材，将使用生成/占位视觉`);
    if (totalDurationSec < 10) warnings.push("总时长过短，可能影响成片完整性");
    if (!tracks.some((t) => t.trackType === "subtitle")) warnings.push("未生成字幕轨道");
    if (!tracks.some((t) => t.trackType === "voiceover")) warnings.push("未生成配音轨道");
    return { ok: issues.length === 0, issues, warnings, stats: { sceneCount: storyboard.length, matchedScenes: matchedSceneIds.size, unmatchedScenes, totalDurationSec, hasNarration, hasVisualPlan } };
  }
}
