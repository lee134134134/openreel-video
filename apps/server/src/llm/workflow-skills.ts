/**
 * Resolve which skill prompts an AI workflow request must follow.
 *
 * Route skills are always loaded first (master -> workflow skills -> gate),
 * then any user-selected/custom skills are appended without duplicates. The
 * optional technical-validation skill is added automatically when the request
 * text mentions code/version/deployment/performance risks or when the caller
 * explicitly asks for it.
 */
import {
  BUILTIN_SKILLS,
  detectWorkflowId,
  normalizeSkillRefs,
  resolveWorkflowSkillRefs,
  SKILL_WORKFLOWS,
  type SkillInput,
  type SkillRef,
  type SkillWorkflowId,
} from "@openreel/plugin-sdk";
import { loadSkillCatalog } from "./skill-loader";

const TECHNICAL_HINT_PATTERN =
  /(代码|命令|脚本|API|SDK|版本|依赖|安装|部署|架构|性能|延迟|吞吐|成本|价格|ROI|基准|实测|benchmark|ComfyUI|indexTTS|模型|报错|故障|安全|隐私|权限|技术审核|技术验证)/i;

export interface ResolveWorkflowSkillsOptions {
  /** Routing workflow id from skills/skill-routing.json. */
  workflow: string;
  /** User-selected / custom skills supplied by the UI or agent loop. */
  skills?: readonly SkillInput[];
  /** Request text used to decide whether the optional technical gate applies. */
  text?: string;
  includeOptional?: boolean;
}

export interface ResolvedWorkflowSkills {
  readonly workflow: string;
  readonly skills: SkillRef[];
  readonly loadedSkillIds: string[];
  readonly missingSkillIds: string[];
}

export function resolveWorkflowSkills(options: ResolveWorkflowSkillsOptions): ResolvedWorkflowSkills {
  const text = options.text ?? "";
  const includeOptional = options.includeOptional ?? TECHNICAL_HINT_PATTERN.test(text);
  const skills = resolveWorkflowSkillRefs(options.workflow, {
    includeOptional,
    skills: options.skills,
  });
  const catalog = loadSkillCatalog();
  const catalogIds = new Set(catalog.skills.map((skill) => skill.id));
  const builtinIds = new Set(BUILTIN_SKILLS.map((skill) => skill.id));
  const missingSkillIds: string[] = [];
  for (const skill of normalizeSkillRefs(skills)) {
    const hasPrompt = Boolean(String(skill.prompt ?? "").trim());
    if (hasPrompt || catalogIds.has(skill.id) || builtinIds.has(skill.id)) continue;
    if (!missingSkillIds.includes(skill.id)) missingSkillIds.push(skill.id);
  }
  return {
    workflow: options.workflow,
    skills,
    loadedSkillIds: skills
      .filter((skill) => Boolean(String(skill.prompt ?? "").trim()) || catalogIds.has(skill.id) || builtinIds.has(skill.id))
      .map((skill) => skill.id),
    missingSkillIds,
  };
}

/**
 * Resolve skill prompts from the validated catalog first so an edited
 * `.opencode/skills/<id>/SKILL.md` takes effect after reload; custom prompt
 * text still wins, then the generated built-in pack is the offline fallback.
 */
export function resolveSkillPromptText(skills?: readonly SkillInput[]): string {
  const catalog = loadSkillCatalog();
  const catalogPrompts = new Map(catalog.skills.map((skill) => [skill.id, skill.prompt]));
  const builtinPrompts = new Map(BUILTIN_SKILLS.map((skill) => [skill.id, skill.prompt]));
  return normalizeSkillRefs(skills)
    .map((skill) => {
      const custom = String(skill.prompt ?? "").trim();
      if (custom) return custom;
      return catalogPrompts.get(skill.id) ?? builtinPrompts.get(skill.id) ?? "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Input/output contract of a routed workflow, rendered for prompt injection. */
export function resolveWorkflowContractText(workflow: string): string {
  const definition = SKILL_WORKFLOWS.find((entry) => entry.id === workflow);
  if (!definition) return "";
  return [
    `【工作流输入契约：${definition.label}】${definition.inputContract.join("；")}`,
    `【工作流输出/交付契约】${definition.outputContract.join("；")}`,
  ].join("\n");
}

/** Combined system prompt for one workflow request: skills + I/O contract. */
export function resolveWorkflowSkillPrompt(options: ResolveWorkflowSkillsOptions): string {
  return [
    resolveSkillPromptText(resolveWorkflowSkills(options).skills),
    resolveWorkflowContractText(options.workflow),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function detectRequestWorkflow(
  text?: string,
  fallback: SkillWorkflowId = "video-script",
): SkillWorkflowId {
  return detectWorkflowId(text, fallback);
}

export { detectWorkflowId };
export type { SkillInput, SkillRef, SkillWorkflowId };
