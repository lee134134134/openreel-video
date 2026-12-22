import { Injectable, Logger } from "@nestjs/common";
import type {
  SkillInput,
  VideogenCharacter,
  VideogenPlan,
  VideogenPromptPack,
  VideogenScenePlan,
} from "@openreel/plugin-sdk";
import { OpencodeClient, hasOpencodeCredentials } from "../llm/opencode.client";
import { resolveWorkflowSkillPrompt } from "../llm/workflow-skills";
import {
  CINEMATIC_LAW,
  CHARACTER_LOCK_NEGATIVE,
  normalizePromptPack,
  stableSeed,
} from "./prompting";
import { completeStructuredJson } from "../llm/structured-output";

interface DirectedScene {
  index?: number;
  characters?: unknown;
  imagePrompt?: unknown;
  videoPrompt?: unknown;
  negativePrompt?: unknown;
  seed?: unknown;
}

interface DirectedPayload {
  characters?: unknown;
  scenes?: unknown;
}

const ID_PATTERN = /[^a-z0-9_-]+/gi;
const DEFAULT_DIRECTOR_BATCH_SIZE = 12;
const DIRECTOR_MAX_TOKENS = Math.max(
  4_000,
  Number(process.env.VIDEOGEN_DIRECTOR_MAX_TOKENS) || 12_000,
);

function text(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

function seedOf(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

function parseCharacters(raw: unknown): VideogenCharacter[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const characters: VideogenCharacter[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const name = text(item.name, 60);
    const appearance = text(item.appearance, 600);
    if (!name || !appearance) continue;
    let id = text(item.id, 40).replace(ID_PATTERN, "-").replace(/^-+|-+$/g, "").toLowerCase();
    if (!id) id = `c${characters.length + 1}`;
    if (seen.has(id)) id = `${id}-${characters.length + 1}`;
    seen.add(id);
    characters.push({
      id,
      name,
      appearance,
      anchorPrompt: text(item.anchorPrompt, 800) || undefined,
      seed: seedOf(item.seed, stableSeed(`${name}|${appearance}`)),
    });
  }
  return characters;
}

function mergeCharacters(
  base: VideogenCharacter[],
  extra: VideogenCharacter[],
): VideogenCharacter[] {
  const merged = [...base];
  const byId = new Map(merged.map((character) => [character.id, character]));
  for (const character of extra) {
    const existing = byId.get(character.id);
    if (existing) {
      existing.appearance = existing.appearance || character.appearance;
      existing.anchorPrompt = existing.anchorPrompt || character.anchorPrompt;
      if (existing.seed === undefined) existing.seed = character.seed;
      continue;
    }
    const sameName = merged.find((item) => item.name === character.name);
    if (sameName) {
      sameName.anchorPrompt = sameName.anchorPrompt || character.anchorPrompt;
      if (sameName.seed === undefined) sameName.seed = character.seed;
      continue;
    }
    byId.set(character.id, character);
    merged.push(character);
  }
  return merged;
}

function mergeScene(
  plan: VideogenPlan,
  scene: VideogenScenePlan,
  directed: DirectedScene | undefined,
  knownIds: Set<string>,
): VideogenScenePlan {
  const requested = Array.isArray(directed?.characters)
    ? directed!.characters!.map((id) => String(id ?? "").trim()).filter((id) => knownIds.has(id))
    : [];
  const characters = requested.length
    ? requested
    : (scene.characters ?? []).filter((id) => knownIds.has(id));
  const merged: VideogenScenePlan = {
    ...scene,
    characters: characters.length ? characters : undefined,
  };
  const override: Partial<VideogenPromptPack> = {
    image: text(directed?.imagePrompt, 2_400) || undefined,
    video: text(directed?.videoPrompt, 1_600) || undefined,
    negative: text(directed?.negativePrompt, 800) || undefined,
    seed: directed?.seed === undefined ? undefined : seedOf(directed.seed, stableSeed(String(scene.index))),
  };
  merged.promptPack = normalizePromptPack(plan, merged, override);
  return merged;
}

/**
 * Second LLM pass that turns the storyboard into model-ready prompts:
 * character bible + anchor prompts, per-shot image/video prompts and a
 * shared negative prompt. Deterministic when the LLM is offline, so the
 * local pipeline never blocks on prompt engineering.
 */
@Injectable()
export class PromptDirectorService {
  private readonly logger = new Logger(PromptDirectorService.name);

  constructor(private readonly client: OpencodeClient) {}

  async direct(
    plan: VideogenPlan,
    options: { skills?: SkillInput[]; text?: string } = {},
  ): Promise<VideogenPlan> {
    const base = this.withDeterministicPacks(plan);
    if (!hasOpencodeCredentials(this.client)) return base;
    const skillPrompt = resolveWorkflowSkillPrompt({
      workflow: "video-script",
      skills: options.skills,
      text: options.text ?? `${plan.options?.title ?? ""}\n${plan.continuityBible ?? ""}`,
    });
    let characters = base.characters ?? [];
    const directedByIndex = new Map<number, DirectedScene>();
    // Batch size is an LLM output-budget concern, not a shot-count cap. The
    // loop covers every scene, so a 100-shot film still gets prompts.
    const batchSize = Math.max(
      1,
      Math.floor(Number(process.env.VIDEOGEN_DIRECTOR_BATCH_SIZE) || DEFAULT_DIRECTOR_BATCH_SIZE),
    );
    for (let start = 0; start < base.scenes.length; start += batchSize) {
      const batch = base.scenes.slice(start, start + batchSize);
      try {
        const payload = await this.complete(
          { ...base, characters },
          batch,
          start,
          base.scenes.length,
          skillPrompt,
        );
        characters = mergeCharacters(characters, parseCharacters(payload.characters));
        const directedScenes = Array.isArray(payload.scenes)
          ? payload.scenes as DirectedScene[]
          : [];
        directedScenes.forEach((entry, position) => {
          // Models sometimes renumber each batch from 0 and sometimes echo the
          // global index. Resolve both without dropping a prompt.
          const local = Number.isFinite(Number(entry?.index)) ? Number(entry.index) : position;
          const target = batch[local]
            ?? batch.find((scene) => scene.index === local)
            ?? batch[position];
          if (target) directedByIndex.set(target.index, entry);
        });
      } catch (error) {
        this.logger.warn(
          `提示词导演第 ${start + 1}-${start + batch.length} 镜失败，使用确定性提示词: ${String((error as Error)?.message ?? error).slice(0, 240)}`,
        );
      }
    }
    const knownIds = new Set(characters.map((character) => character.id));
    const fallbackIds = new Set((base.characters ?? []).map((character) => character.id));
    const merged: VideogenPlan = {
      ...base,
      characters: characters.length ? characters : base.characters,
      scenes: base.scenes.map((scene, position) =>
        mergeScene(
          { ...base, characters: characters.length ? characters : base.characters },
          scene,
          directedByIndex.get(scene.index) ?? directedByIndex.get(position),
          knownIds.size ? knownIds : fallbackIds,
        ),
      ),
    };
    return {
      ...merged,
      characters: (merged.characters ?? []).map((character) => ({
        ...character,
        anchorPrompt: character.anchorPrompt || this.anchorPrompt(merged, character),
      })),
    };
  }

  /** Fill every missing promptPack without calling any model. */
  withDeterministicPacks(plan: VideogenPlan): VideogenPlan {
    const characters = (plan.characters ?? []).map((character) => ({
      ...character,
      seed: character.seed ?? stableSeed(`${character.name}|${character.appearance}`),
      anchorPrompt: character.anchorPrompt || this.anchorPrompt(plan, character),
    }));
    const next: VideogenPlan = { ...plan, characters: characters.length ? characters : undefined };
    return {
      ...next,
      scenes: next.scenes.map((scene) => ({
        ...scene,
        characters: scene.characters?.filter((id) => characters.some((character) => character.id === id)),
        promptPack: scene.promptPack ?? normalizePromptPack(next, scene),
      })),
    };
  }

  private anchorPrompt(plan: VideogenPlan, character: VideogenCharacter): string {
    return [
      `Character reference portrait of ${character.name}: ${character.appearance}.`,
      "Front-facing three-quarter portrait, neutral studio background, even soft light, full costume visible, photorealistic skin texture, sharp focus, same face from every angle.",
      plan.continuityBible ? `Film continuity: ${plan.continuityBible}` : "",
      "No text, no logo, no watermark, no collage, no multiple people.",
    ].filter(Boolean).join("\n").slice(0, 1_200);
  }

  private async complete(
    plan: VideogenPlan,
    scenes: VideogenScenePlan[],
    start: number,
    total: number,
    skillPrompt: string,
  ): Promise<DirectedPayload> {
    const structured = await completeStructuredJson(this.client, {
      maxTokens: DIRECTOR_MAX_TOKENS,
      reasoningEffort: "low",
      messages: [
        {
          role: "system",
          content: [
            "你是电影分镜的提示词导演（prompt director），负责把分镜计划规范化为可直接交给本地 ComfyUI / SDXL / Flux / Wan 模型的提示词。",
            "任务：1) 为反复出现的人物建立角色圣经（固定外观描述、锚点肖像提示词、固定 seed）；2) 为每个镜头写 imagePrompt（画面：地点、时间/天气、人物、服装、动作、道具、光线方向、景别、焦段、构图）；3) 写 videoPrompt（单镜头内连续动作 + 单一运镜，强调从首帧无缝开始、不跳切、不换场）；4) 写 negativePrompt（排除文字、水印、卡通、换脸、身份漂移、闪烁、畸形肢体、违背物理的运动）。",
            "硬要求：同一人物在不同镜头中的外观描述必须逐字一致；不改变用户已写的 narration、durationSec、motion；不新增镜头；不输出 Markdown 或解释。",
            "分批要求：输入可能只包含全片的一部分镜头；只处理给定范围内的镜头，characters 只列本次新增或本次出现的人物，已有角色沿用输入里的 id。",
            "语言要求：imagePrompt、videoPrompt、negativePrompt、appearance、anchorPrompt 一律用英文（图像/视频模型的 CLIP 只理解英文）；narration 等用户可见文本保持原语言。",
            "一致性要求：相邻镜头保持场景/服装/光线/色调连续；动作要符合物理常识（重力、接触、惯性），避免瞬移与肢体扭曲；运镜与动作节奏匹配 narration 时长。",
            "只输出严格 JSON：{characters:[{id,name,appearance,anchorPrompt,seed}],scenes:[{index,characters:[角色id],imagePrompt,videoPrompt,negativePrompt,seed}]}。",
            skillPrompt,
            CINEMATIC_LAW,
            `身份漂移负向词参考：${CHARACTER_LOCK_NEGATIVE}`,
          ].filter(Boolean).join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            title: plan.options?.title,
            continuityBible: plan.continuityBible,
            characters: plan.characters ?? [],
            sceneRange: `${start + 1}-${start + scenes.length} / ${total}`,
            scenes: scenes.map((scene) => ({
              index: scene.index,
              narration: scene.narration,
              subtitle: scene.subtitle,
              durationSec: scene.durationSec,
              visualPrompt: scene.visualPrompt,
              motion: scene.motion,
              motionDescription: scene.motionDescription,
              characters: scene.characters,
            })),
          }),
        },
      ],
      label: `提示词导演（${start + 1}-${start + scenes.length}/${total}）`,
      validate: (raw) => {
        if (!raw || typeof raw !== "object") throw new Error("提示词导演没有返回 JSON 对象");
        return raw as DirectedPayload;
      },
    });
    return structured.value;
  }
}
