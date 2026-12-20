/**
 * Creative skills for the OpenReel agent. The catalogue and the id -> prompt
 * resolution are shared with the web client through @openreel/plugin-sdk so
 * the settings UI and the server never drift.
 */
import { DEFAULT_SKILL_IDS_BY_CATEGORY } from "@openreel/plugin-sdk";

export {
  BUILTIN_SKILLS,
  DEFAULT_SKILL_IDS_BY_CATEGORY,
  SKILL_CATEGORIES,
  normalizeSkillRefs,
  resolveSkillPrompt,
  skillsForCategory,
} from "@openreel/plugin-sdk";
export type {
  SkillCategory,
  SkillCategoryInfo,
  SkillDefinition,
  SkillInput,
  SkillRef,
} from "@openreel/plugin-sdk";

/** Skills loaded when a video-creation call supplies none. */
export const DEFAULT_SKILL_IDS: readonly string[] =
  DEFAULT_SKILL_IDS_BY_CATEGORY.video;
