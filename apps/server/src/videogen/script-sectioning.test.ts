import { describe, expect, it } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import {
  mergeScriptSectionPlans,
  splitScriptSections,
} from "./script-sectioning";

function plan(
  title: string,
  count: number,
  characters: VideogenPlan["characters"] = [],
): VideogenPlan {
  return {
    options: { title, aspectRatio: "16:9", fps: 24, resolution: 720 },
    continuityBible: title,
    characters,
    scenes: Array.from({ length: count }, (_, index) => ({
      index,
      narration: `${title}-${index}`,
      durationSec: 5,
      visualPrompt: `v-${title}-${index}`,
      characters: characters?.[0] ? [characters[0].id] : undefined,
    })),
    estimatedDurationSec: count * 5,
  };
}

describe("splitScriptSections", () => {
  it("keeps a short article as one section", () => {
    const sections = splitScriptSections("短文章。只有一句。", 1_000);
    expect(sections).toHaveLength(1);
    expect(sections[0].text).toContain("短文章");
  });

  it("splits long paragraph-aware text in order without dropping content", () => {
    const article = Array.from({ length: 6 }, (_, index) =>
      `段落${index}：${"内容".repeat(120)}`,
    ).join("\n\n");
    const sections = splitScriptSections(article, 1_000);
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.every((section) => section.text.length <= 1_000)).toBe(true);
    const joined = sections.map((section) => section.text).join("\n");
    for (let index = 0; index < 6; index += 1) {
      expect(joined).toContain(`段落${index}：`);
    }
    const positions = Array.from({ length: 6 }, (_, index) =>
      joined.indexOf(`段落${index}：`),
    );
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("hard-splits one oversized paragraph at the section budget", () => {
    const sections = splitScriptSections("甲".repeat(2_500), 1_000);
    expect(sections).toHaveLength(3);
    expect(sections.every((section) => section.text.length <= 1_000)).toBe(true);
    expect(sections.map((section) => section.text).join("")).toBe("甲".repeat(2_500));
  });
});

describe("mergeScriptSectionPlans", () => {
  it("reindexes scenes and merges character bibles across sections", () => {
    const first = plan("第一段", 2, [
      { id: "keeper", name: "守塔人", appearance: "灰白短发", seed: 1 },
    ]);
    const second = plan("第二段", 3, [
      { id: "keeper", name: "守塔人", appearance: "不应覆盖", seed: 2 },
      { id: "boat", name: "船员", appearance: "蓝色雨衣", seed: 3 },
    ]);
    const merged = mergeScriptSectionPlans([first, second], "影片");
    expect(merged.scenes).toHaveLength(5);
    expect(merged.scenes.map((scene) => scene.index)).toEqual([0, 1, 2, 3, 4]);
    expect(merged.scenes.map((scene) => scene.narration)).toEqual([
      "第一段-0",
      "第一段-1",
      "第二段-0",
      "第二段-1",
      "第二段-2",
    ]);
    expect(merged.characters).toHaveLength(2);
    // The first definition of a recurring character wins.
    expect(merged.characters?.find((character) => character.id === "keeper")?.appearance).toBe("灰白短发");
    expect(merged.scenes[2].characters).toEqual(["keeper"]);
    expect(merged.estimatedDurationSec).toBe(25);
  });
});
