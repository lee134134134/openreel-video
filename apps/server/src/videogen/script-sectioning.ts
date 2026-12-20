import type {
  VideogenCharacter,
  VideogenPlan,
  VideogenScenePlan,
} from "@openreel/plugin-sdk";

/**
 * Long-form screenplay sectioning.
 *
 * The old pipeline truncated the source article at 12k characters and capped
 * the plan at 12 shots / 300 seconds. That made the shot count an arbitrary
 * product limit instead of a consequence of the writing. The product now lets
 * the model decide how many shots the narration and storyboard need, so a long
 * markdown article is split into ordered sections and adapted section by
 * section. Each section is checkpointed by ScriptService, and the final plan is
 * merged back in order.
 */
export const DEFAULT_SCRIPT_SECTION_CHARS = 4_000;

/** Never split below this; a tiny section is not worth another LLM round-trip. */
export const MIN_SCRIPT_SPLIT_CHARS = 800;

export interface ScriptSection {
  index: number;
  text: string;
}

/** Split a paragraph that is longer than the section budget. */
function splitLongBlock(block: string, maxChars: number): string[] {
  const pieces: string[] = [];
  // Keep sentence punctuation at the end of its sentence, and also split on
  // hard line breaks so markdown lists/code do not become one huge block.
  const sentences = block.split(/(?<=[。！？!?；;])|\n/);
  let current = "";
  for (const sentence of sentences) {
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      if (current.trim()) {
        pieces.push(current.trim());
        current = "";
      }
      for (let offset = 0; offset < sentence.length; offset += maxChars) {
        pieces.push(sentence.slice(offset, offset + maxChars));
      }
      continue;
    }
    if (current && current.length + sentence.length > maxChars) {
      pieces.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces.filter(Boolean);
}

/**
 * Paragraph-aware split. Section order is preserved, and every source character
 * ends up in exactly one section (whitespace may be normalized).
 */
export function splitScriptSections(
  article: string,
  maxChars = DEFAULT_SCRIPT_SECTION_CHARS,
): ScriptSection[] {
  const text = String(article ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  const limit = Math.max(
    MIN_SCRIPT_SPLIT_CHARS,
    Math.floor(Number(maxChars)) || DEFAULT_SCRIPT_SECTION_CHARS,
  );
  if (text.length <= limit) return [{ index: 0, text }];

  const raw: string[] = [];
  let current = "";
  for (const block of text.split(/\n{2,}/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.length > limit) {
      if (current.trim()) {
        raw.push(current.trim());
        current = "";
      }
      raw.push(...splitLongBlock(trimmed, limit));
      continue;
    }
    if (current && current.length + trimmed.length + 2 > limit) {
      raw.push(current.trim());
      current = "";
    }
    current += (current ? "\n\n" : "") + trimmed;
  }
  if (current.trim()) raw.push(current.trim());
  return raw.map((text, index) => ({ index, text }));
}

/**
 * Merge per-section plans into one continuous film.
 *
 * Scene indices are renumbered from zero so checkpoint file names and the
 * composed timeline stay ordered. Character definitions from later sections
 * only fill gaps; the first definition wins, preserving identity continuity.
 */
export function mergeScriptSectionPlans(
  plans: VideogenPlan[],
  fallbackTitle: string,
): VideogenPlan {
  const first = plans[0];
  if (!first) throw new Error("没有可合并的分镜计划");

  const characters: VideogenCharacter[] = [];
  const byId = new Map<string, VideogenCharacter>();
  for (const plan of plans) {
    for (const character of plan.characters ?? []) {
      const key = character.id || character.name;
      if (!key) continue;
      const existing = byId.get(key);
      if (existing) {
        if (!existing.anchorPrompt && character.anchorPrompt) existing.anchorPrompt = character.anchorPrompt;
        if (existing.seed === undefined && character.seed !== undefined) existing.seed = character.seed;
        continue;
      }
      const copy = { ...character, id: character.id || `c${characters.length + 1}` };
      byId.set(key, copy);
      characters.push(copy);
    }
  }

  const characterIds = new Set(characters.map((character) => character.id));
  const scenes: VideogenScenePlan[] = plans
    .flatMap((plan) => plan.scenes)
    .map((scene, index) => ({
      ...scene,
      index,
      characters: scene.characters?.filter((id) => characterIds.has(id)),
    }));

  return {
    options: {
      ...first.options,
      title: first.options.title || fallbackTitle.slice(0, 120) || "未命名视频",
    },
    continuityBible: plans.map((plan) => plan.continuityBible).find(Boolean),
    characters: characters.length ? characters : undefined,
    scenes,
    estimatedDurationSec: Math.round(
      scenes.reduce((sum, scene) => sum + (Number(scene.durationSec) || 0), 0) * 1000,
    ) / 1000,
  };
}
