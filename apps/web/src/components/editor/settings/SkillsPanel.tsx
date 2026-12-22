import React, { useMemo, useState } from "react";
import { Pencil, Plus, Sparkles, Trash2 } from "@/icons/lucide-compat";
import {
  ToolcraftButton as Button,
  ToolcraftIconButton as IconButton,
  ToolcraftSegmentedControl,
  ToolcraftSwitchControl,
  ToolcraftText as Text,
  ToolcraftTextAreaControl,
  ToolcraftTextInputControl,
} from "@openreel/ui";
import {
  BUILTIN_SKILLS,
  SKILL_CATEGORIES,
  type SkillCategory,
  type SkillDefinition,
} from "@openreel/plugin-sdk";
import { useSkillsStore } from "../../../stores/skills-store";

interface EditorDraft {
  /** Present when editing an existing custom skill. */
  id?: string;
  name: string;
  description: string;
  prompt: string;
}

const EMPTY_DRAFT: EditorDraft = { name: "", description: "", prompt: "" };

/**
 * Settings → 技能. Skills are prompt modules appended to the LLM request for
 * one feature (video creation / TTS script / 口播). Free models are weak at
 * following long instructions, so a skill pins the output format and tone.
 */
export const SkillsPanel: React.FC = () => {
  const [category, setCategory] = useState<SkillCategory>("video");
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const customSkills = useSkillsStore((state) => state.customSkills);
  const enabled = useSkillsStore((state) => state.enabled);
  const addSkill = useSkillsStore((state) => state.addSkill);
  const updateSkill = useSkillsStore((state) => state.updateSkill);
  const removeSkill = useSkillsStore((state) => state.removeSkill);
  const toggleSkill = useSkillsStore((state) => state.toggleSkill);

  const skills = useMemo<SkillDefinition[]>(
    () => [...BUILTIN_SKILLS, ...customSkills].filter((skill) => skill.category === category),
    [category, customSkills],
  );
  const categoryInfo = SKILL_CATEGORIES.find((entry) => entry.id === category);

  const saveDraft = (): void => {
    if (!draft) return;
    if (!draft.prompt.trim()) return;
    if (draft.id) {
      updateSkill(draft.id, {
        name: draft.name,
        description: draft.description,
        prompt: draft.prompt,
      });
    } else {
      addSkill({
        name: draft.name,
        description: draft.description,
        category,
        prompt: draft.prompt,
      });
    }
    setDraft(null);
  };

  return (
    <div className="space-y-4 pb-4">
      <div>
        <Text type="body" color="primary" className="text-sm font-medium">
          技能
        </Text>
        <Text type="supporting" color="secondary" className="mt-0.5 block text-xs leading-relaxed">
          技能是追加给大模型的规范提示词。使用能力有限的免费模型时，用技能锁定输出格式、语气和镜头规范，
          比在对话里反复强调更稳定。
        </Text>
      </div>

      <ToolcraftSegmentedControl
        ariaLabel="技能分类"
        options={SKILL_CATEGORIES.map((entry) => ({ value: entry.id, label: entry.label }))}
        value={category}
        onChange={(value) => {
          setCategory(value as SkillCategory);
          setDraft(null);
        }}
      />

      <Text type="supporting" color="secondary" className="block text-[11px]">
        {categoryInfo?.description}
        {category !== "general" && (
          <span className="text-fg-3"> 「通用」分类中的技能也会同时生效。</span>
        )}
      </Text>

      <div className="space-y-2">
        {skills.map((skill) => {
          const checked = enabled[category].includes(skill.id);
          const editing = draft?.id === skill.id;
          return (
            <div
              key={skill.id}
              className="rounded-lg border border-border bg-background-tertiary p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Text type="supporting" color="primary" className="truncate text-sm font-medium">
                      {skill.name}
                    </Text>
                    {skill.builtin && (
                      <span className="shrink-0 rounded border border-border px-1 py-0.5 text-[9px] text-fg-3">
                        {skill.origin === "project" ? "AI FDE Hub" : "内置"}
                      </span>
                    )}
                  </div>
                  <Text type="supporting" color="secondary" className="mt-0.5 block text-[11px] leading-relaxed">
                    {skill.description}
                  </Text>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {!skill.builtin && (
                    <>
                      <IconButton
                        label="编辑技能"
                        icon={<Pencil size={13} aria-hidden />}
                        size="sm"
                        variant="ghost"
                        onClick={() => setDraft({
                          id: skill.id,
                          name: skill.name,
                          description: skill.description,
                          prompt: skill.prompt,
                        })}
                      />
                      <IconButton
                        label="删除技能"
                        icon={<Trash2 size={13} aria-hidden />}
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          removeSkill(skill.id);
                          if (editing) setDraft(null);
                        }}
                      />
                    </>
                  )}
                  <ToolcraftSwitchControl
                    ariaLabel={`启用 ${skill.name}`}
                    checked={checked}
                    onCheckedChange={() => toggleSkill(category, skill.id)}
                    showLabel={false}
                  />
                </div>
              </div>
              {editing && draft && (
                <SkillEditor
                  draft={draft}
                  onChange={setDraft}
                  onSave={saveDraft}
                  onCancel={() => setDraft(null)}
                />
              )}
            </div>
          );
        })}

        {skills.length === 0 && (
          <div className="rounded-lg border border-dashed border-border bg-background-tertiary p-3">
            <Text type="supporting" color="secondary" className="block text-xs">
              该分类还没有技能。新增一个自定义技能来规范这个功能的输出。
            </Text>
          </div>
        )}
      </div>

      {draft && !draft.id ? (
        <SkillEditor
          draft={draft}
          onChange={setDraft}
          onSave={saveDraft}
          onCancel={() => setDraft(null)}
        />
      ) : (
        <Button
          label="新增技能"
          icon={<Plus size={13} aria-hidden />}
          variant="secondary"
          size="md"
          onClick={() => setDraft({ ...EMPTY_DRAFT })}
        />
      )}

      <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-bg-2/40 p-3">
        <Sparkles size={13} className="mt-0.5 shrink-0 text-primary" aria-hidden />
        <Text type="supporting" color="secondary" className="text-[11px] leading-relaxed">
          提示：自定义技能只保存在本浏览器，启用后会在对应功能的下一次请求中注入。
          AI FDE Hub 项目技能来自 .opencode/skills，由服务端按工作流强制加载
          （总控 → 领域技能 → quality-gate），这里的开关只控制是否额外追加该技能。
        </Text>
      </div>
    </div>
  );
};

function SkillEditor({
  draft,
  onChange,
  onSave,
  onCancel,
}: {
  draft: EditorDraft;
  onChange: (draft: EditorDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  return (
    <div className="mt-3 space-y-2 border-t border-border/70 pt-3">
      <ToolcraftTextInputControl
        label="技能名称"
        value={draft.name}
        onChange={(name) => onChange({ ...draft, name })}
        placeholder="例如：测评口吻 / 严格 JSON 输出"
        width="100%"
      />
      <ToolcraftTextInputControl
        label="一句话说明"
        value={draft.description}
        onChange={(description) => onChange({ ...draft, description })}
        placeholder="这个技能约束什么？"
        width="100%"
      />
      <ToolcraftTextAreaControl
        label="提示词"
        value={draft.prompt}
        onChange={(prompt) => onChange({ ...draft, prompt })}
        placeholder="写给大模型的规范：语气、结构、必须遵守的格式、禁止项…"
        rows={8}
        width="100%"
      />
      <div className="flex items-center justify-end gap-2">
        <Button label="取消" variant="secondary" size="sm" onClick={onCancel} />
        <Button
          label={draft.id ? "保存" : "添加"}
          variant="primary"
          size="sm"
          isDisabled={!draft.prompt.trim()}
          onClick={onSave}
        />
      </div>
    </div>
  );
}

export default SkillsPanel;
