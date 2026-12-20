import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  BUILTIN_SKILLS,
  DEFAULT_SKILL_IDS_BY_CATEGORY,
  SKILL_CATEGORIES,
  type SkillCategory,
  type SkillDefinition,
  type SkillInput,
} from "@openreel/plugin-sdk";

export interface NewSkillInput {
  name: string;
  description?: string;
  category: SkillCategory;
  prompt: string;
}

type EnabledByCategory = Record<SkillCategory, string[]>;

function makeId(): string {
  const uuid = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `custom-${uuid}`;
}

function defaultEnabled(): EnabledByCategory {
  return SKILL_CATEGORIES.reduce((acc, category) => {
    acc[category.id] = [...DEFAULT_SKILL_IDS_BY_CATEGORY[category.id]];
    return acc;
  }, {} as EnabledByCategory);
}

function normalizeEnabled(value: unknown): EnabledByCategory {
  const base = defaultEnabled();
  if (!value || typeof value !== "object") return base;
  const record = value as Record<string, unknown>;
  for (const category of SKILL_CATEGORIES) {
    const ids = record[category.id];
    if (Array.isArray(ids)) {
      base[category.id] = ids.map(String).filter(Boolean);
    }
  }
  return base;
}

interface SkillsState {
  /** User-created skills, persisted locally. Built-ins live in the SDK. */
  customSkills: SkillDefinition[];
  /** Active skill ids per category; the "general" category applies everywhere. */
  enabled: EnabledByCategory;
  addSkill: (input: NewSkillInput) => SkillDefinition;
  updateSkill: (id: string, patch: Partial<Pick<SkillDefinition, "name" | "description" | "prompt">>) => void;
  removeSkill: (id: string) => void;
  toggleSkill: (category: SkillCategory, id: string) => void;
  setEnabled: (category: SkillCategory, ids: string[]) => void;
  /** Active definitions for one feature, including the general category. */
  activeSkills: (category: SkillCategory) => SkillDefinition[];
  /** Wire format for the server: custom skills carry their prompt. */
  activeSkillInputs: (category: SkillCategory) => SkillInput[];
}

function allSkills(customSkills: readonly SkillDefinition[]): SkillDefinition[] {
  return [...BUILTIN_SKILLS, ...customSkills];
}

function idsFor(enabled: EnabledByCategory, category: SkillCategory): string[] {
  if (category === "general") return [...enabled.general];
  return [...new Set([...enabled.general, ...enabled[category]])];
}

export const useSkillsStore = create<SkillsState>()(
  persist(
    (set, get) => ({
      customSkills: [],
      enabled: defaultEnabled(),

      addSkill: (input) => {
        const skill: SkillDefinition = {
          id: makeId(),
          name: input.name.trim() || "未命名技能",
          description: input.description?.trim() ?? "",
          category: input.category,
          prompt: input.prompt.trim(),
        };
        set((state) => ({
          customSkills: [...state.customSkills, skill],
          enabled: {
            ...state.enabled,
            [skill.category]: [...state.enabled[skill.category], skill.id],
          },
        }));
        return skill;
      },

      updateSkill: (id, patch) => set((state) => ({
        customSkills: state.customSkills.map((skill) => (
          skill.id === id
            ? {
                ...skill,
                ...patch,
                name: patch.name !== undefined ? patch.name.trim() || skill.name : skill.name,
                prompt: patch.prompt !== undefined ? patch.prompt : skill.prompt,
              }
            : skill
        )),
      })),

      removeSkill: (id) => set((state) => ({
        customSkills: state.customSkills.filter((skill) => skill.id !== id),
        enabled: SKILL_CATEGORIES.reduce((acc, category) => {
          acc[category.id] = state.enabled[category.id].filter((skillId) => skillId !== id);
          return acc;
        }, {} as EnabledByCategory),
      })),

      toggleSkill: (category, id) => set((state) => {
        const current = state.enabled[category];
        return {
          enabled: {
            ...state.enabled,
            [category]: current.includes(id)
              ? current.filter((skillId) => skillId !== id)
              : [...current, id],
          },
        };
      }),

      setEnabled: (category, ids) => set((state) => ({
        enabled: { ...state.enabled, [category]: [...new Set(ids)] },
      })),

      activeSkills: (category) => {
        const skills = allSkills(get().customSkills);
        return idsFor(get().enabled, category)
          .map((id) => skills.find((skill) => skill.id === id))
          .filter((skill): skill is SkillDefinition => Boolean(skill));
      },

      activeSkillInputs: (category) => get().activeSkills(category).map((skill) => (
        skill.builtin
          ? { id: skill.id, name: skill.name, category: skill.category }
          : { id: skill.id, name: skill.name, category: skill.category, prompt: skill.prompt }
      )),
    }),
    {
      name: "openreel-skills",
      version: 1,
      partialize: (state) => ({
        customSkills: state.customSkills,
        enabled: state.enabled,
      }),
      // Categories are added over time: always backfill missing buckets so
      // `enabled[category]` is never undefined after rehydration.
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<SkillsState>;
        return {
          ...current,
          ...saved,
          customSkills: Array.isArray(saved.customSkills)
            ? saved.customSkills
            : current.customSkills,
          enabled: normalizeEnabled(saved.enabled),
        };
      },
      migrate: (persisted) => {
        const next = (persisted ?? {}) as Record<string, unknown>;
        next.enabled = normalizeEnabled(next.enabled);
        if (!Array.isArray(next.customSkills)) next.customSkills = [];
        return next as unknown as SkillsState;
      },
    },
  ),
);
