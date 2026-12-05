import { describe, expect, it, vi, beforeEach } from "vitest";

const addSubtitle = vi.fn();
const importMedia = vi.fn();
const addTrack = vi.fn();
const addClip = vi.fn();
let mediaItems = [{ id: "m1" }];

vi.mock("../stores/project-store", () => ({
  useProjectStore: {
    getState: () => ({
      project: {
        mediaLibrary: { items: mediaItems },
        timeline: { tracks: [{ id: "t1", locked: false, role: "dialogue", name: "配音" }] },
      },
      addSubtitle,
      importMedia,
      addTrack,
      addClip,
    }),
  },
}));

vi.mock("../stores/timeline-store", () => ({
  useTimelineStore: {
    getState: () => ({ playheadPosition: 1.5 }),
  },
}));

import { refillSubtitleTrack, refillVoiceoverTrack } from "./track-refill";

describe("track-refill", () => {
  beforeEach(() => {
    addSubtitle.mockReset();
    importMedia.mockReset();
    addTrack.mockReset();
    addClip.mockReset();
    mediaItems = [{ id: "m1" }];
  });

  it("refills subtitle segments", async () => {
    addSubtitle.mockResolvedValue(undefined);
    const result = await refillSubtitleTrack([
      { text: "你好", startTime: 0, endTime: 1 },
      { text: " ", startTime: 1, endTime: 2 },
    ]);
    expect(result.success).toBe(true);
    expect(result.count).toBe(1);
    expect(addSubtitle).toHaveBeenCalledTimes(1);
  });

  it("refills voiceover to dialogue track", async () => {
    importMedia.mockImplementation(async () => {
      mediaItems = [{ id: "m1" }, { id: "m2" }];
      return { success: true };
    });
    addClip.mockResolvedValue({ success: true, actionId: "clip-1" });
    const blob = new Blob(["wav"], { type: "audio/wav" });
    const result = await refillVoiceoverTrack({ blob, startTime: 2 });
    expect(result.success).toBe(true);
    expect(importMedia).toHaveBeenCalled();
    expect(addClip).toHaveBeenCalledWith("t1", "m2", 2);
  });
});
