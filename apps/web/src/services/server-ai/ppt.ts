import type { SkillInput, VideogenJobDTO, VideogenPlan, VideogenPresenter, VideogenPresenterPosition } from "@openreel/plugin-sdk";
import { apiRequest } from "./api";

export type PptPresenterPosition = VideogenPresenterPosition;

export type PptLayout =
  | "cover"
  | "bullets"
  | "three_cards"
  | "split_left_right"
  | "hero_quote"
  | "closing";

export interface PptSlide {
  id: string;
  layout: PptLayout;
  title: string;
  bullets: string[];
  narration: string;
  imagePrompt?: string;
  durationSec: number;
}

export interface PptDeck {
  version: "1.0";
  title: string;
  theme: string;
  aspectRatio: "16:9" | "9:16" | "1:1" | "4:5";
  slides: PptSlide[];
}

export interface GeneratePptInput {
  markdown: string;
  title?: string;
  slideCount?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:5";
  voiceId?: string;
  language?: string;
  skills?: SkillInput[];
  /** Corner presenter overlay (数字人小窗) rendered over every slide. */
  presenter?: VideogenPresenter;
  createJob?: boolean;
  projectId?: string;
}

export interface GeneratePptResult {
  deck: PptDeck;
  plan: VideogenPlan;
  job?: VideogenJobDTO;
  warning?: string;
}

/** MD 文档 → 「一屏一观点」幻灯片分镜 + 口播稿 + 可渲染 VideogenPlan。 */
export function generatePptPlan(input: GeneratePptInput): Promise<GeneratePptResult> {
  return apiRequest<GeneratePptResult>("/videogen/ppt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}
