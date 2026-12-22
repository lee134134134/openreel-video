import type { VideogenClip, VideogenPlan, VideogenPresenter, VideogenScenePlan } from "@openreel/plugin-sdk";

/** 适配器规格 - ComfyUI 风格的元数据。 */
export interface AdapterSpec {
  id: string;
  label: string;
  type: "image" | "video" | "audio" | "postprocess";
  /** 优先级越高越先被选中；默认 0。 */
  priority?: number;
  /** 该适配器声明的能力标签，用于自动匹配场景 */
  tags?: string[];
}

export interface SceneGenerationOptions {
  outDir: string;
  width: number;
  height: number;
  fps: number;
  voiceId?: string;
  /** Film-wide continuity bible; every keyframe must reuse this art direction. */
  continuity?: string;
  /** Previous scene's visual prompt, for match-cut continuity. */
  previousVisualPrompt?: string;
  /** Locked character anchor stills, keyed by character id. */
  characterAnchors?: Record<string, string>;
  /**
   * Last frame of the previous shot. The current shot must open on exactly
   * this frame so consecutive clips join without a visible cut.
   */
  chainedFirstFrame?: string;
  /** Small corner presenter card rendered over slide scenes (PPT digital human). */
  presenter?: VideogenPresenter;
}

/** Result of a one-time plan preflight (character anchors, shared assets). */
export interface PlanPreparation {
  characterAnchors?: Record<string, string>;
  warnings?: string[];
}

/** 本地视频生成适配器契约。 */
export interface LocalVideogenAdapter {
  readonly id: string;
  readonly label: string;
  readonly spec: AdapterSpec;
  /**
   * Optional preflight before the first scene. Used to lock character
   * identities with anchor portraits that every later shot must reuse.
   */
  prepare?(
    plan: VideogenPlan,
    options: { outDir: string; width: number; height: number; fps: number },
  ): Promise<PlanPreparation>;
  generateScene(
    scene: VideogenScenePlan,
    options: SceneGenerationOptions,
  ): Promise<VideogenClip>;
}
