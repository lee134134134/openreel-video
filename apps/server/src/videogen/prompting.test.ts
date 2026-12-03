import { describe, it, expect } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import {
  CHARACTER_LOCK_NEGATIVE,
  CINEMATIC_LAW,
  normalizePromptPack,
  stableSeed,
} from "./prompting";

const plan: VideogenPlan = {
  options: { title: "灯塔", aspectRatio: "16:9", fps: 24, resolution: 720 },
  continuityBible: "冷青暗部、35mm 镜头、黄昏海风",
  characters: [
    {
      id: "keeper",
      name: "守塔人",
      appearance: "五十岁男性，灰白短发，深蓝工装外套，面容风霜",
      seed: 123,
      anchorPrompt: "守塔人锚点肖像",
    },
  ],
  scenes: [
    {
      index: 0,
      narration: "他推开铁门",
      durationSec: 4,
      visualPrompt: "黄昏的灯塔入口，守塔人推开生锈的铁门",
      motionDescription: "缓慢推近",
      characters: ["keeper"],
    },
  ],
  estimatedDurationSec: 4,
};

describe("prompt engineering", () => {
  it("normalizes prompts with verbatim character lock, film law and negatives", () => {
    const pack = normalizePromptPack(plan, plan.scenes[0]);
    expect(pack.image).toContain(plan.characters![0].appearance);
    expect(pack.image).toContain("冷青暗部");
    expect(pack.image).toContain(CINEMATIC_LAW);
    expect(pack.video).toContain("从给定首帧无缝开始");
    expect(pack.negative).toContain("cartoon");
    expect(pack.negative).toContain(CHARACTER_LOCK_NEGATIVE);
    expect(pack.seed).toBe(123);
  });

  it("keeps LLM creative copy but never drops the hard locks", () => {
    const pack = normalizePromptPack(plan, plan.scenes[0], {
      image: "低机位特写，风掀起工装衣角",
      negative: "extra fingers",
    });
    expect(pack.image).toContain("低机位特写");
    expect(pack.image).toContain(plan.characters![0].appearance);
    expect(pack.negative).toContain("extra fingers");
    expect(pack.negative).toContain("different face");
  });

  it("produces deterministic seeds", () => {
    expect(stableSeed("same-input")).toBe(stableSeed("same-input"));
    expect(stableSeed("a")).not.toBe(stableSeed("b"));
  });
});
