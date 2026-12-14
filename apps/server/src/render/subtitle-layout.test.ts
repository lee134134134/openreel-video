import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUBTITLE_LAYOUT,
  detectSubtitleConflicts,
  estimateSubtitleBox,
  planSubtitleCues,
  subtitleLayoutMetrics,
  wrapSubtitleLines,
} from "./subtitle-layout";

const FHD = { width: 1920, height: 1080 };

describe("subtitleLayoutMetrics", () => {
  it("scales the font from the shorter side and caps chars per line", () => {
    const fhd = subtitleLayoutMetrics(1920, 1080);
    expect(fhd.fontSize).toBe(49);
    expect(fhd.maxCjkCharsPerLine).toBeLessThanOrEqual(DEFAULT_SUBTITLE_LAYOUT.maxCjkCharsPerLine);
    expect(fhd.maxLatinCharsPerLine).toBeLessThanOrEqual(DEFAULT_SUBTITLE_LAYOUT.maxLatinCharsPerLine);

    const portrait = subtitleLayoutMetrics(1080, 1920);
    expect(portrait.fontSize).toBe(49);
    expect(portrait.maxCjkCharsPerLine).toBeLessThanOrEqual(fhd.maxCjkCharsPerLine);
  });
});

describe("wrapSubtitleLines", () => {
  it("never exceeds the limit for Chinese and loses no characters", () => {
    const text = "开场先给结果，然后讲清楚节奏与运镜，最后给出行动号召。";
    const lines = wrapSubtitleLines(text, 12);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(12);
    expect(lines.join("")).toBe(text);
  });

  it("prefers punctuation boundaries", () => {
    const lines = wrapSubtitleLines("这一句话刚好到这里，后面是新的意思。", 12);
    expect(lines[0].endsWith("，")).toBe(true);
  });

  it("keeps whole Latin words instead of cutting them", () => {
    const lines = wrapSubtitleLines("extraordinarily short words here", 10);
    expect(lines[0]).toBe("extraordinarily");
    for (const line of lines) expect(line.split(" ").every((word) => word.length > 0)).toBe(true);
  });
});

describe("planSubtitleCues", () => {
  it("splits a long Chinese span into contiguous two-line cues covering the whole span", () => {
    const text = "第一句话说清楚开场钩子，第二句话展开核心信息，第三句话给出证据，第四句话收束行动号召，记得收藏。";
    const cues = planSubtitleCues({ text, startSec: 2, endSec: 14 }, FHD.width, FHD.height);
    expect(cues.length).toBeGreaterThan(1);
    expect(cues[0].startSec).toBe(2);
    expect(cues[cues.length - 1].endSec).toBe(14);
    for (let i = 1; i < cues.length; i += 1) expect(cues[i].startSec).toBeCloseTo(cues[i - 1].endSec, 5);
    for (const cue of cues) expect(cue.text.split("\n").length).toBeLessThanOrEqual(2);
    expect(cues.map((cue) => cue.text.replace(/\n/g, "")).join("")).toBe(text);
  });

  it("leaves a short span unchanged", () => {
    const span = { text: "第一句", startSec: 0, endSec: 1.5 };
    expect(planSubtitleCues(span, FHD.width, FHD.height)).toEqual([span]);
  });

  it("returns no cue for empty text", () => {
    expect(planSubtitleCues({ text: "  ", startSec: 0, endSec: 1 }, FHD.width, FHD.height)).toEqual([]);
  });
});

describe("detectSubtitleConflicts", () => {
  it("accepts a short bottom-centered caption", () => {
    expect(detectSubtitleConflicts({ text: "一句话讲清楚", ...FHD })).toEqual([]);
  });

  it("flags overlong text that needs more than two lines", () => {
    const conflicts = detectSubtitleConflicts({
      text: "这是一段特别长的字幕文案，长到已经超过了单行可以容纳的字数上限，而且还会继续更长更长更长，直到超过两行，所以一定会被检测出来。",
      ...FHD,
    });
    expect(conflicts.map((conflict) => conflict.kind)).toContain("too-many-lines");
  });

  it("flags one unwrappable token that alone exceeds the line limit", () => {
    const conflicts = detectSubtitleConflicts({
      text: "supercalifragilisticexpialidocious-and-then-some-more-characters-to-exceed-the-line-limit",
      ...FHD,
    });
    expect(conflicts.map((conflict) => conflict.kind)).toContain("too-long");
  });

  it("flags overlap with bottom-area elements", () => {
    const metrics = subtitleLayoutMetrics(FHD.width, FHD.height);
    const box = estimateSubtitleBox("字幕位置", FHD.width, FHD.height, metrics);
    const conflicts = detectSubtitleConflicts({
      text: "字幕位置",
      ...FHD,
      obstacles: [{ ...box, label: "底部进度条" }],
    });
    expect(conflicts.some((conflict) => conflict.kind === "overlap" && conflict.message.includes("底部进度条"))).toBe(true);
  });

  it("keeps the estimated box horizontally centered", () => {
    const metrics = subtitleLayoutMetrics(FHD.width, FHD.height);
    const box = estimateSubtitleBox("居中字幕", FHD.width, FHD.height, metrics);
    expect(Math.abs(box.x + box.width / 2 - FHD.width / 2)).toBeLessThanOrEqual(1);
    expect(box.y + box.height).toBeLessThanOrEqual(FHD.height);
  });
});
