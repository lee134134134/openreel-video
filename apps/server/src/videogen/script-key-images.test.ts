import { describe, expect, it } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { applyKeyImages } from "./key-images";

function plan(count: number): VideogenPlan {
  return {
    options: { title: "t", aspectRatio: "16:9", fps: 24, resolution: 720 },
    scenes: Array.from({ length: count }, (_, index) => ({
      index,
      narration: `s${index}`,
      durationSec: 3,
      visualPrompt: `v${index}`,
    })),
    estimatedDurationSec: count * 3,
  };
}

describe("applyKeyImages", () => {
  it("uses one image per scene verbatim when there are enough images", () => {
    const result = applyKeyImages(plan(2), ["/a.png", "/b.png", "/c.png"]);
    expect(result.scenes[0].referenceImage).toBe("/a.png");
    expect(result.scenes[1].referenceImage).toBe("/b.png");
    expect(result.scenes[0].shotSpec).toBeUndefined();
  });

  it("spreads a single image as a reference across every scene", () => {
    const result = applyKeyImages(plan(3), ["/ref.png"]);
    expect(result.scenes.map((scene) => scene.shotSpec?.referenceImage)).toEqual([
      "/ref.png",
      "/ref.png",
      "/ref.png",
    ]);
    expect(result.scenes.every((scene) => scene.referenceImage === undefined)).toBe(true);
  });

  it("honours an explicit mode and ignores empty input", () => {
    const forced = applyKeyImages(plan(2), ["/a.png"], "keyframe");
    expect(forced.scenes[0].referenceImage).toBe("/a.png");
    expect(forced.scenes[1].referenceImage).toBeUndefined();
    expect(applyKeyImages(plan(2), [])).toEqual(plan(2));
  });

  it("marks character references as identity lock and style references as visual style lock", () => {
    const character = applyKeyImages(plan(2), ["/face.png"], "character");
    expect(character.scenes.every((scene) => scene.shotSpec?.referenceImage === "/face.png")).toBe(true);
    expect(character.scenes.every((scene) => scene.shotSpec?.referenceRole === "character")).toBe(true);
    expect(character.scenes.every((scene) => scene.referenceImage === undefined)).toBe(true);

    const style = applyKeyImages(plan(2), ["/graded.png"], "style");
    expect(style.scenes.every((scene) => scene.shotSpec?.referenceRole === "style")).toBe(true);
    expect(style.scenes.every((scene) => scene.shotSpec?.referenceImage === "/graded.png")).toBe(true);
  });
});
