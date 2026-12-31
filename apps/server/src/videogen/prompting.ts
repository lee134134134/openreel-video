import type {
  VideogenCharacter,
  VideogenPlan,
  VideogenPromptPack,
  VideogenScenePlan,
} from "@openreel/plugin-sdk";

/**
 * Shared prompt engineering for the cinematic engine. Both the LLM prompt
 * director and the deterministic fallback write through this module, so every
 * keyframe/video prompt carries the same film law, character lock and
 * continuity bible regardless of which model produced the creative copy.
 */

export const CINEMATIC_NEGATIVE_PROMPT = [
  "cartoon",
  "anime",
  "illustration",
  "painting",
  "3d render",
  "cgi",
  "video game",
  "flat design",
  "powerpoint",
  "slide",
  "presentation",
  "poster",
  "infographic",
  "diagram",
  "title card",
  "text",
  "letters",
  "captions",
  "watermark",
  "logo",
  "ui",
  "low quality",
  "blurry",
  "plastic skin",
  "oversaturated",
  "flicker",
  "frame flicker",
  "temporal artifacts",
  "jitter",
  "warped hands",
  "extra fingers",
  "deformed limbs",
  "bad anatomy",
  "face distortion",
  "object morphing",
  "floating objects",
  "physically impossible motion",
].join(", ");

/** Identity drift is the most common failure of multi-shot AI films. */
export const CHARACTER_LOCK_NEGATIVE = [
  "different face",
  "different person",
  "changed hairstyle",
  "changed costume",
  "inconsistent identity",
  "face morphing",
  "face swap",
  "extra characters",
].join(", ");

/**
 * Talking-head performance law (adapted from lonely-dance-lab/digital-human-real-skill,
 * MIT). A presenter shot fails when it "moves unlike a human", not when it lacks
 * resolution: gaze must breathe, blinks must be irregular, the mouth must relax
 * between sentences, and the body must keep breathing. Appended to every shot that
 * contains a character so live / oral / remix plans share one performance standard.
 */
export const TALKING_HEAD_PERFORMANCE_POSITIVE = [
  "Natural gaze mostly at the lens with occasional brief motivated gaze shifts returning within 1.5s.",
  "Irregular natural blinks landing on sentence pauses and gaze returns.",
  "Mouth relaxed and closed between sentences, jaw loose, only a hint of upper teeth while speaking.",
  "Subtle head sway following speech stress; shoulders rise gently with breathing throughout.",
  "Hands rest still at a natural resting position; at most one simple gesture per sentence.",
  "Single continuous take, real-time speed, no camera push or cut, do not freeze on the final frame.",
].join(" ");

/** Performance-side negatives: the ways a digital presenter looks fake. */
export const TALKING_HEAD_PERFORMANCE_NEGATIVE = [
  "staring fixed gaze",
  "mechanical metronomic blinking",
  "frozen mouth between sentences",
  "stiff mannequin body",
  "exaggerated pantomime",
  "camera push-in",
  "mid-shot cuts",
  "frozen final frame",
].join(", ");

/** Photographic law appended to every scene prompt. Short enough to survive
 * gateway prompt limits, strict enough to keep the deck out of the film. */
export const CINEMATIC_LAW = [
  "Photorealistic cinematic film still from a live-action movie.",
  "Shot on ARRI Alexa 35, 35mm anamorphic lens, cinematic widescreen composition.",
  "Natural motivated lighting, true-to-life skin texture with visible pores and fine hair.",
  "Shallow depth of field, realistic bokeh, subtle 35mm film grain, halation.",
  "Muted teal-and-amber cinematic colour grade, deep shadows, preserved highlights.",
  "Real locations and real props, documentary-level physical detail.",
  "No text, no captions, no titles, no logos, no watermark.",
  "Not a cartoon, anime, illustration, 3D render, CGI, poster, infographic or presentation slide.",
].join(" ");

const clampText = (value: string, max: number): string =>
  value.length > max ? value.slice(0, max).trimEnd() : value;

/** Deterministic 31-bit seed so a retry reproduces the same shot. */
export function stableSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 2_147_483_647;
}

export function charactersForScene(
  plan: VideogenPlan | undefined,
  scene: VideogenScenePlan,
): VideogenCharacter[] {
  const all = plan?.characters ?? [];
  if (!all.length) return [];
  const ids = scene.characters?.length
    ? scene.characters
    : all.length === 1
      ? [all[0].id]
      : [];
  return ids
    .map((id) => all.find((character) => character.id === id))
    .filter((character): character is VideogenCharacter => Boolean(character));
}

/** Verbatim identity block reused in every prompt that contains the character. */
export function characterLockText(characters: readonly VideogenCharacter[]): string {
  if (!characters.length) return "";
  return characters
    .map((character) =>
      `${character.name}（${character.id}）：${character.appearance}`,
    )
    .join("；");
}

export interface PromptPackOverride {
  image?: string;
  video?: string;
  negative?: string;
  seed?: number;
}

/**
 * Merge LLM-authored creative copy with the non-negotiable locks. The output
 * is safe to hand straight to ComfyUI: it already contains the character
 * bible, film continuity, photographic law and identity negatives.
 */
export function normalizePromptPack(
  plan: VideogenPlan | undefined,
  scene: VideogenScenePlan,
  override?: PromptPackOverride,
): VideogenPromptPack {
  const cast = charactersForScene(plan, scene);
  const lock = characterLockText(cast);
  const continuity = String(plan?.continuityBible ?? "").trim();
  const visual = String(scene.visualPrompt ?? "").trim();

  const imageBase = String(override?.image ?? "").trim() || visual;
  const imageParts = [
    imageBase,
    lock ? `Character lock（同一人物，必须逐字复用）：${lock}` : "",
    continuity ? `Film continuity：${continuity}` : "",
    CINEMATIC_LAW,
  ].filter(Boolean);

  const motion = String(scene.motionDescription ?? "").trim()
    || "镜头保持单一连续运动，轻微呼吸感，不切镜、不换景";
  const videoBase = String(override?.video ?? "").trim()
    || [visual, motion].filter(Boolean).join("。");
  const videoParts = [
    videoBase,
    lock ? `保持以下人物完全一致：${lock}` : "",
    cast.length ? TALKING_HEAD_PERFORMANCE_POSITIVE : "",
    "从给定首帧无缝开始，动作连续，镜头不跳切；画面中不要出现文字、字幕或水印。",
  ].filter(Boolean);

  const negative = [
    CINEMATIC_NEGATIVE_PROMPT,
    cast.length ? CHARACTER_LOCK_NEGATIVE : "",
    cast.length ? TALKING_HEAD_PERFORMANCE_NEGATIVE : "",
    String(override?.negative ?? "").trim(),
  ].filter(Boolean).join(", ");

  return {
    image: clampText(imageParts.join("\n"), 3_800),
    video: clampText(videoParts.join("\n"), 1_800),
    negative: clampText(negative, 1_200),
    // The leading character's seed is reused so a recurring face is sampled
    // from the same noise in every shot; retries reproduce the same frame.
    seed: override?.seed ?? cast[0]?.seed ?? stableSeed(`${plan?.options?.title ?? ""}|${visual}|${scene.index}`),
  };
}

/** Full image prompt for the cinematic adapter (promptPack first). */
export function buildCinematicPrompt(
  scene: VideogenScenePlan,
  continuity?: string,
  previousVisualPrompt?: string,
): string {
  const parts = [
    String(scene.promptPack?.image ?? scene.visualPrompt ?? "").trim(),
    scene.motionDescription ? `Camera: ${String(scene.motionDescription).trim()}` : "",
    continuity && !scene.promptPack ? `Film continuity: ${continuity.trim()}` : "",
    previousVisualPrompt ? `Match-cut from the previous shot: ${previousVisualPrompt.trim()}` : "",
    scene.promptPack ? "" : CINEMATIC_LAW,
  ].filter(Boolean);
  return parts.join("\n").slice(0, 3_800);
}
