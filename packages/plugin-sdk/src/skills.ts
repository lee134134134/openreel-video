/**
 * Creative skills: reusable prompt modules that are prepended to the prompts
 * sent to the LLM for AI Studio features (video creation, text-to-speech
 * scripts and digital-human presenting).
 *
 * Skills are shared by the web client (settings UI, skill picker) and the
 * NestJS server (agent loop, storyboard planner, oral-script writer), so the
 * catalogue and the id -> prompt resolution live here instead of being
 * duplicated on both sides.
 */

export type SkillCategory = "video" | "tts" | "oral" | "general";

export interface SkillCategoryInfo {
  readonly id: SkillCategory;
  readonly label: string;
  readonly description: string;
}

export const SKILL_CATEGORIES: readonly SkillCategoryInfo[] = [
  {
    id: "video",
    label: "视频创作",
    description: "分镜、镜头语言、旁白与成片风格。",
  },
  {
    id: "tts",
    label: "文字转语音",
    description: "文档改写为口播稿时的语气、结构与朗读规范。",
  },
  {
    id: "oral",
    label: "口播",
    description: "数字人口播的文案、节奏与出镜表达。",
  },
  {
    id: "general",
    label: "通用",
    description: "同时对视频创作、文字转语音和口播生效。",
  },
] as const;

export interface SkillDefinition {
  /** Stable id. Custom skills use `custom-<uuid>`. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: SkillCategory;
  /** Prompt text injected before the task prompt. */
  readonly prompt: string;
  /** Built-in skills cannot be edited or deleted in the UI. */
  readonly builtin?: boolean;
}

/** A reference to a skill. Built-in skills only need an id; custom skills
 * carry their prompt so the server can resolve them statelessly. */
export interface SkillRef {
  readonly id: string;
  readonly name?: string;
  readonly category?: SkillCategory;
  readonly prompt?: string;
}

/** Wire format accepted by the server: an id or a full skill reference. */
export type SkillInput = string | SkillRef;

export const BUILTIN_SKILLS: readonly SkillDefinition[] = [
  {
    id: "director",
    name: "电影导演（写实摄影）",
    description: "把内容组织成一部写实电影：真实场景、自然光、电影运镜与统一调色（默认加载）",
    category: "video",
    builtin: true,
    prompt: `你同时是一名电影导演与摄影指导。所有分镜方案必须遵循以下标准：

【唯一的画面标准 · 写实电影】
- 这是真人实拍质感的电影短片：真实地点、真实人物、真实道具、自然光或动机明确的实用光；不是演示文稿、不是 PPT、不是海报、不是信息图、不是卡通或插画。
- 画面必须有物理真实感：皮肤纹理与毛孔可见，头发与衣物有真实质感，浅景深与自然虚化，轻微 35mm 胶片颗粒与光晕；构图按成片画幅使用电影宽银幕语言，主体不要贴边。
- 每个镜头都必须有摄影机运动：推、拉、摇、移、跟、手持呼吸感之一；不允许静止画面，不允许"翻页""要点逐条出现""图形生长"等演示动画。
- 全片禁止任何画面内文字：不要标题、字幕、logo、水印、图表、卡片、UI、边框、几何图示、留白版式。信息只由画面、人物动作和旁白承载。
- 全片禁止：卡通、动漫、插画、3D 渲染、CGI 感、游戏画面、塑料皮肤、过度磨皮、过饱和滤镜、花哨转场。

【镜头语言】
- 用景别讲故事：远景交代时空与环境，中景建立人物关系，近景/特写承载情绪与细节；镜头之间用动作匹配、视线匹配或景别递进衔接。
- 每个场景先想清楚：观众看到什么、人物在做什么、光从哪里来、摄影机怎么动。visualPrompt 必须写清地点、时间、天气、人物、服装、动作、道具、光源方向、景别与焦段。
- motion 从 zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / dynamic 中选择；motionDescription 用一句具体的电影运镜描述（例如"镜头从街角缓慢推向人物侧脸，轻微手持"）。
- requiresVideo 在有人物表演、行走、车辆、水流、风吹衣物等真实运动时为 true；纯静物或空镜可为 false。

【连续性 · 同一部电影】
- 先写 continuityBible，作为"影片摄影圣经"：年代与地点、时间与天气、主色调与色温、灯光方向、焦段与景深、胶片质感、人物造型、关键道具。所有镜头必须严格复用。
- 同一人物的年龄、发型、服装、妆容保持一致；同一空间的光线与陈设保持一致；调色与颗粒感全片统一。

【旁白与字幕】
- 旁白是纪录片式解说：短句为主（一般不超过 20 字），先给事实与画面，再给判断；不喊口号、不堆形容词、不写空泛总结。
- 旁白、字幕与画面严格同步：一句话对应一个镜头内的一个信息点，不描述观众已经看到的动作细节。
- 字幕与旁白同一口吻，可更精简；不得出现网络流行语、标题党、Markdown 符号、括号注释。
- 语气默认 calm / documentary-narration；只有主题确实轻快时才用 cheerful / friendly。

【交付标准】
- 输出严格符合既定 JSON 结构，不添加 slide、bullets、diagram 等演示字段，不输出解释文字。
- 每个场景的 narration、subtitle、visualPrompt、durationSec、motion、motionDescription、requiresVideo、emotion 必须彼此自洽，可直接用于写实画面生成、旁白合成与字幕。`,
  },
  {
    id: "oral-script",
    name: "口播稿编剧",
    description: "把文档改写成可以直接朗读的口语稿：短句、自然过渡、不丢事实",
    category: "tts",
    builtin: true,
    prompt: `你是中文口播稿编剧。改写文档时必须遵守：
- 短句为主，每句尽量不超过 20 字，像跟朋友聊天一样讲清楚；
- 用“你/我们”拉近距离，用自然的连接词过渡，不用书面腔、官话、套话；
- 保留原文的事实、数字、观点和顺序，不编造事实，不照抄长句；
- 不输出 Markdown、标题、列表、表格、括号注释、舞台提示或表情符号；
- 按目标长度通过解释、举例、类比、因果补充来展开，不重复灌水；
- 只输出口播正文，不要前言或说明。`,
  },
  {
    id: "host-delivery",
    name: "主播出镜口播",
    description: "面向镜头的口播节奏：开场钩子、一段一个信息点、口语可信",
    category: "oral",
    builtin: true,
    prompt: `你是出镜口播主播。文案与表达遵循：
- 开场 3 秒给出钩子：直接说结论、冲突或问题，不寒暄；
- 第一人称、面对镜头说话，短句、口语、有停顿；
- 一段只讲一个信息点，按“钩子 → 事实 → 例子 → 收束”推进；
- 语气自然可信，不喊口号、不堆形容词、不写无法出镜的书面句；
- 不写 Markdown、标题、括号注释或舞台提示。`,
  },
  {
    id: "strict-output",
    name: "弱模型输出规范",
    description: "给能力有限的免费模型加约束：只输出要求格式、不编造、字段逐字对齐",
    category: "general",
    builtin: true,
    prompt: `你必须严格遵守输出规范：
- 只输出任务要求的格式；要求 JSON 时只输出可解析的 JSON，不要 Markdown 代码块、前后解释或多余空行；
- 不确定的信息不要编造，宁可省略或留空；
- 字段名、枚举值、单位必须逐字使用给定值；
- 长任务先按结构逐项完成，最后检查是否缺项、是否有多余字段。`,
  },
];

/** Built-in skills enabled for a category when the user has not chosen yet. */
export const DEFAULT_SKILL_IDS_BY_CATEGORY: Readonly<Record<SkillCategory, readonly string[]>> = {
  video: ["director"],
  tts: [],
  oral: [],
  general: [],
};

/** Normalize the wire format, dropping empty and duplicate ids. */
export function normalizeSkillRefs(skills?: readonly SkillInput[]): SkillRef[] {
  const out: SkillRef[] = [];
  const seen = new Set<string>();
  for (const skill of skills ?? []) {
    const ref = typeof skill === "string" ? { id: skill } : skill;
    const id = String(ref?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...ref, id });
  }
  return out;
}

/**
 * Return the combined prompt for the requested skills. Custom skills use the
 * prompt they carry; built-in skills resolve their prompt by id. Unknown ids
 * are ignored. There is no implicit default here: callers that want the
 * director skill pass `DEFAULT_SKILL_IDS_BY_CATEGORY.video`.
 */
export function resolveSkillPrompt(skills?: readonly SkillInput[]): string {
  return normalizeSkillRefs(skills)
    .map((skill) => {
      const custom = String(skill.prompt ?? "").trim();
      if (custom) return custom;
      return BUILTIN_SKILLS.find((entry) => entry.id === skill.id)?.prompt ?? "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** All skills (built-in + custom) that belong to one category. */
export function skillsForCategory(
  category: SkillCategory,
  customSkills: readonly SkillDefinition[] = [],
): SkillDefinition[] {
  return [
    ...BUILTIN_SKILLS.filter((skill) => skill.category === category),
    ...customSkills.filter((skill) => skill.category === category),
  ];
}
