import { Injectable } from "@nestjs/common";
import type { SkillInput, VideogenPlan } from "@openreel/plugin-sdk";
import { resolveWorkflowSkills } from "../llm/workflow-skills";
import { ScriptService } from "./script.service";

export interface LivePlanInput {
  /** Spoken script or markdown */
  text: string;
  /** Face/character reference image URL or local path */
  faceImage?: string;
  /** Recommended person preset id */
  person?: string;
  /** Outfit/style preset id */
  outfit?: string;
  /** Optional background/style */
  scene?: string;
  voiceId?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1";
  targetDurationSec?: number;
  /** Creative skills for the script/plan pass (口播 category + general). */
  skills?: SkillInput[];
}

const OUTFITS: Record<string, string> = {
  casual: "casual modern outfit, clean t-shirt and jacket, natural everyday style",
  business: "professional business suit, neat formal outfit, confident host look",
  street: "trendy streetwear outfit, stylish layered clothing, urban fashion",
  tech: "smart casual tech host outfit, minimalist modern clothing",
  traditional: "elegant traditional Chinese clothing, tasteful modern-traditional style",
};

const PERSONAS: Record<string, { name: string; appearance: string; voiceId?: string; scene: string }> = {
  "pro-host-f": {
    name: "职业主播（女）",
    appearance: "female professional host, 28-35 years old, natural makeup, neat hairstyle, confident friendly smile",
    voiceId: "default",
    scene: "clean studio background, soft cinematic key light, modern news desk vibe",
  },
  "pro-host-m": {
    name: "职业主播（男）",
    appearance: "male professional host, 30-40 years old, neat short hair, calm confident expression",
    voiceId: "default",
    scene: "clean studio background, soft cinematic key light, modern news desk vibe",
  },
  "blogger-casual": {
    name: "生活博主",
    appearance: "young lifestyle blogger, friendly relaxed vibe, natural makeup, approachable smile",
    voiceId: "default",
    scene: "cozy living room background, warm daylight, casual lifestyle atmosphere",
  },
  "tech-reviewer": {
    name: "科技测评博主",
    appearance: "tech reviewer, smart casual look, focused and clear expression, modern creator style",
    voiceId: "default",
    scene: "modern desk setup background, soft RGB accent light, clean tech studio",
  },
  "course-teacher": {
    name: "课程讲师",
    appearance: "knowledgeable teacher, trustworthy and friendly, clear expression, professional educator",
    voiceId: "default",
    scene: "minimal classroom/office background, bright even lighting, clean educational setting",
  },
};

@Injectable()
export class LiveService {
  constructor(private readonly scripts: ScriptService) {}

  outfitPrompt(id?: string): string {
    if (!id) return OUTFITS.casual;
    return OUTFITS[id] ?? id;
  }

  async buildPlan(input: LivePlanInput): Promise<VideogenPlan> {
    const persona = PERSONAS[input.person ?? ""] ?? PERSONAS["pro-host-f"];
    const outfit = this.outfitPrompt(input.outfit);
    const scene = (input.scene ?? persona.scene ?? "clean studio background, soft cinematic lighting").trim();
    const skills = resolveWorkflowSkills({
      workflow: "oral-presenter",
      skills: input.skills,
      text: input.text,
    }).skills;
    const base = await this.scripts.adaptArticle({
      article: input.text,
      title: "数字人口播",
      targetDurationSec: input.targetDurationSec ?? 30,
      aspectRatio: (input.aspectRatio ?? "9:16") as any,
      styleHint: `photoreal digital presenter, talking head, ${persona.appearance}, ${outfit}, ${scene}`,
      skills,
    });
    const plan = base.plan;
    // Inject the face reference and outfit into characters/scenes so cinematic adapter
    // keeps identity and applies outfit styling ("自动换头换衣服" via reference+prompt).
    const character = {
      id: "host",
      name: persona.name,
      appearance: `${input.faceImage ? "same person as reference face, " : ""}${persona.appearance}, ${outfit}, consistent identity, natural skin texture, realistic`,
      anchorPrompt: `portrait of the same host person, ${persona.appearance}, ${outfit}, ${scene}, front facing, photorealistic`,
    };
    plan.characters = [character, ...(plan.characters ?? []).filter(c => c.id !== 'host')].slice(0, 4);
    plan.scenes = plan.scenes.map((s, i) => ({
      ...s,
      characters: ["host"],
      referenceImage: input.faceImage || s.referenceImage,
      visualPrompt: `Photorealistic talking-head presenter video, same person as reference image, ${outfit}, ${scene}. ${s.visualPrompt || s.narration}. Natural speaking gestures, subtle head movement, eye contact, cinematic lighting.`,
      motion: s.motion || (i % 2 === 0 ? "zoom-in" : "dynamic"),
      requiresVideo: true,
    }));
    plan.options = {
      ...plan.options,
      title: plan.options.title || "数字人口播",
      aspectRatio: (input.aspectRatio ?? "9:16") as any,
      ttsVoiceId: input.voiceId || persona.voiceId || plan.options.ttsVoiceId,
    };
    return plan;
  }
}
