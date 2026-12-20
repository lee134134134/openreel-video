import type { VideogenPlan } from "@openreel/plugin-sdk";

export type KeyImageMode = "auto" | "keyframe" | "reference" | "character" | "style";

/**
 * Attach user key images to a plan.
 *
 * - `keyframe`: one image per scene, used verbatim as that shot's keyframe.
 * - `reference`: the same image(s) guide every shot's image model, spread
 *   evenly when there are several.
 * - `character`: like reference, but the image defines the recurring digital
 *   human / protagonist (face, hair, outfit must stay consistent).
 * - `style`: like reference, but the image defines the visual quality and
 *   style (lighting, color, texture, composition) — not the person.
 * - `auto`: keyframe when there is at least one image per scene (the user
 *   provided the whole shot list), reference otherwise.
 */
export function applyKeyImages(
  plan: VideogenPlan,
  keyImages?: string[],
  mode: KeyImageMode = "auto",
): VideogenPlan {
  const images = (keyImages ?? []).map((value) => String(value ?? "").trim()).filter(Boolean);
  if (!images.length || !plan.scenes?.length) return plan;
  const resolved = mode === "auto"
    ? (images.length >= plan.scenes.length ? "keyframe" : "reference")
    : mode === "character" || mode === "style"
      ? "reference"
      : mode;
  const referenceRole = mode === "character" || mode === "style" ? mode : undefined;
  const count = plan.scenes.length;
  const scenes = plan.scenes.map((scene, index) => {
    const image = resolved === "keyframe"
      ? images[index]
      : images[Math.floor((index * images.length) / count)];
    if (!image) return scene;
    return resolved === "keyframe"
      ? { ...scene, referenceImage: image }
      : {
          ...scene,
          shotSpec: {
            ...(scene.shotSpec ?? {}),
            referenceImage: image,
            ...(referenceRole ? { referenceRole } : {}),
          },
        };
  });
  return { ...plan, scenes };
}
