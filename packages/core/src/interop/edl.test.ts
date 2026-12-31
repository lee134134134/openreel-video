import { describe, expect, it } from "vitest";
import type { MediaItem, Project } from "../types/project";
import type { Clip, Track, Transition } from "../types/timeline";
import {
  edlFileName,
  exportProjectToEdl,
  formatEdlEventNumber,
  formatEdlReel,
  formatEdlTimecode,
} from "./edl";

function makeMedia(id: string, name: string, type: MediaItem["type"] = "video"): MediaItem {
  return {
    id,
    name,
    type,
    fileHandle: null,
    blob: null,
    metadata: {
      duration: 120,
      width: 1920,
      height: 1080,
      frameRate: 24,
      codec: "h264",
      sampleRate: 48000,
      channels: 2,
      fileSize: 0,
    },
    thumbnailUrl: null,
    waveformData: null,
    sourceFile: { name: `${name}.mp4`, size: 1, lastModified: 0 },
  };
}

let clipSeq = 0;
function makeClip(partial: Partial<Clip> & { mediaId: string; startTime: number }): Clip {
  clipSeq += 1;
  const duration = partial.duration ?? 4;
  return {
    id: partial.id ?? `clip-${clipSeq}`,
    mediaId: partial.mediaId,
    trackId: partial.trackId ?? "v1",
    startTime: partial.startTime,
    duration,
    inPoint: partial.inPoint ?? 0,
    outPoint: partial.outPoint ?? duration,
    effects: [],
    audioEffects: [],
    transform: {
      position: { x: 0, y: 0 },
      scale: { x: 1, y: 1 },
      rotation: 0,
      anchor: { x: 0, y: 0 },
      opacity: 1,
    },
    blendMode: undefined,
    blendOpacity: undefined,
    colorGrading: undefined,
    volume: 1,
    keyframes: [],
    speed: partial.speed,
    reversed: partial.reversed,
    speedKeyframes: partial.speedKeyframes,
    freezeFrames: partial.freezeFrames,
    metadata: undefined,
  } as Clip;
}

function makeTrack(clips: Clip[], transitions: Transition[] = [], extra?: Partial<Track>): Track {
  return {
    id: "v1",
    type: "video",
    name: "V1",
    clips,
    transitions,
    locked: false,
    hidden: false,
    muted: false,
    solo: false,
    ...extra,
  };
}

function makeProject(tracks: Track[], name = "Test Project", fps = 24): Project {
  return {
    id: "p1",
    name,
    settings: { width: 1920, height: 1080, frameRate: fps, sampleRate: 48000, channels: 2 },
    mediaLibrary: { items: [makeMedia("m1", "Shot A"), makeMedia("m2", "Shot B")] },
    timeline: { tracks, subtitles: [], duration: 30, markers: [] },
  } as unknown as Project;
}

describe("formatEdlEventNumber", () => {
  it("pads to three digits, widening at 1000", () => {
    expect(formatEdlEventNumber(1)).toBe("001");
    expect(formatEdlEventNumber(999)).toBe("999");
    expect(formatEdlEventNumber(1000)).toBe("1000");
    expect(formatEdlEventNumber(12345)).toBe("12345");
  });
});

describe("formatEdlTimecode", () => {
  it("formats seconds as HH:MM:SS:FF", () => {
    expect(formatEdlTimecode(0, 24)).toBe("00:00:00:00");
    expect(formatEdlTimecode(1, 24)).toBe("00:00:01:00");
    expect(formatEdlTimecode(1.5, 24)).toBe("00:00:01:12");
    expect(formatEdlTimecode(3661 + 12 / 24, 24)).toBe("01:01:01:12");
  });

  it("clamps overflow hours at 23", () => {
    expect(formatEdlTimecode(24 * 3600, 24)).toBe("23:59:59:23");
  });
});

describe("formatEdlReel", () => {
  it("sanitizes reel names to 8 uppercase chars", () => {
    expect(formatEdlReel("my source file.mp4")).toBe("MY_SOURC");
    expect(formatEdlReel("")).toBe("AX");
    expect(formatEdlReel("!!!")).toBe("AX");
    expect(formatEdlReel("abcdefghijkl")).toBe("ABCDEFGH");
  });
});

describe("exportProjectToEdl", () => {
  it("exports a simple two-clip track with cut events", () => {
    const track = makeTrack([
      makeClip({ mediaId: "m1", startTime: 0, duration: 4, inPoint: 2 }),
      makeClip({ mediaId: "m2", startTime: 4, duration: 4 }),
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.events).toBe(2);
    expect(result.issues).toHaveLength(0);
    expect(result.edl).toContain("TITLE: Test Project");
    expect(result.edl).toContain("FCM: NON-DROP FRAME");
    const eventLines = result.edl.split("\n").filter((line) => /^\d{3,4} /.test(line));
    expect(eventLines).toHaveLength(2);
    // Source TC base 01:00:00:00; clip1 inPoint=2 → src in 01:00:02:00.
    expect(eventLines[0]).toContain("01:00:02:00 01:00:06:00 00:00:00:00 00:00:04:00");
    // Record TC base 00:00:00:00.
    expect(eventLines[1]).toContain("01:00:00:00 01:00:04:00 00:00:04:00 00:00:08:00");
  });

  it("converts crossfade into a head D event and trims the previous recordOut", () => {
    const a = makeClip({ id: "a", mediaId: "m1", startTime: 0, duration: 4 });
    const b = makeClip({ id: "b", mediaId: "m2", startTime: 4, duration: 4 });
    const track = makeTrack([a, b], [
      {
        id: "t1",
        clipAId: "a",
        clipBId: "b",
        type: "crossfade",
        duration: 1,
        params: {},
      },
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.events).toBe(3);
    expect(result.issues).toHaveLength(0);
    const lines = result.edl.split("\n");
    const dIndex = lines.findIndex((line) => line.includes(" D    024"));
    expect(dIndex).toBeGreaterThan(-1);
    // D event record range [3s, 4s] source from clip b.
    expect(lines[dIndex]).toContain("01:00:00:00 01:00:01:00 00:00:03:00 00:00:04:00");
    // Previous event recordOut trimmed to 3s.
    const cLines = lines.filter((line) => /^\d{3,4}  \S+ V     C /.test(line));
    expect(cLines[0]).toContain("00:00:00:00 00:00:03:00");
    // "TO CLIP NAME" comment follows the D event.
    expect(lines[dIndex + 2]).toBe("* TO CLIP NAME: Shot B");
  });

  it("downgrades unsupported transitions with an issue", () => {
    const a = makeClip({ mediaId: "m1", startTime: 0, duration: 4 });
    const b = makeClip({ mediaId: "m2", startTime: 4, duration: 4 });
    const track = makeTrack([a, b], [
      { id: "t1", clipAId: "a", clipBId: "b", type: "wipe", duration: 1, params: {} },
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.events).toBe(2);
    expect(result.issues.map((issue) => issue.code)).toContain("transition-downgraded");
    expect(result.edl).not.toContain(" D ");
  });

  it("clips record overlap to the next clip start and records an issue", () => {
    const a = makeClip({ mediaId: "m1", startTime: 0, duration: 6 });
    const b = makeClip({ mediaId: "m2", startTime: 4, duration: 4 });
    const track = makeTrack([a, b]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.issues.map((issue) => issue.code)).toContain("record-overlap-clipped");
    const cLines = result.edl.split("\n").filter((line) => /^\d{3,4}  \S+ V     C /.test(line));
    expect(cLines[0]).toContain("00:00:00:00 00:00:04:00");
  });

  it("applies constant speed to the source range", () => {
    const track = makeTrack([
      makeClip({ mediaId: "m1", startTime: 0, duration: 4, inPoint: 1, speed: 2 }),
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.issues).toHaveLength(0);
    const eventLine = result.edl.split("\n").find((line) => /^\d{3} /.test(line));
    // srcIn=1s, recordSpan=4s at 2x → srcOut=1+8=9s.
    expect(eventLine).toContain("01:00:01:00 01:00:09:00 00:00:00:00 00:00:04:00");
  });

  it("flags reversed, speed keyframes and freeze frames as issues", () => {
    const track = makeTrack([
      makeClip({
        mediaId: "m1",
        startTime: 0,
        duration: 4,
        reversed: true,
        speedKeyframes: [{ id: "k1", time: 0, speed: 2, easing: "linear" }],
        freezeFrames: [{ id: "f1", clipId: "c", sourceTime: 1, startTime: 1, duration: 1 }],
      }),
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain("reversed-unsupported");
    expect(codes).toContain("speed-keyframes-unsupported");
    expect(codes).toContain("freeze-frames-unsupported");
  });

  it("prefers the requested trackId and skips hidden/empty tracks by default", () => {
    const hidden = makeTrack([makeClip({ mediaId: "m1", startTime: 0 })], [], { id: "v0", hidden: true });
    const audio = makeTrack([makeClip({ mediaId: "m2", startTime: 0 })], [], { id: "a1", type: "audio" });
    const target = makeTrack([makeClip({ mediaId: "m1", startTime: 0 })], [], { id: "v2" });
    const result = exportProjectToEdl(makeProject([hidden, audio, target]));
    expect(result.events).toBe(1);
    expect(result.edl).toContain("* FROM CLIP NAME:");
  });

  it("returns a header-only EDL with an issue when no video track exists", () => {
    const result = exportProjectToEdl(makeProject([]));
    expect(result.events).toBe(0);
    expect(result.issues.map((issue) => issue.code)).toContain("no-video-track");
    expect(result.edl).toContain("TITLE: Test Project");
    expect(result.edl.endsWith("\n")).toBe(true);
  });

  it("dissolve on the first clip degrades to a cut with an issue", () => {
    const a = makeClip({ id: "a", mediaId: "m1", startTime: 0, duration: 4 });
    const b = makeClip({ id: "b", mediaId: "m2", startTime: 4, duration: 4 });
    const track = makeTrack([a, b], [
      { id: "t1", clipAId: "a", clipBId: "a", type: "dipToBlack", duration: 1, params: {} },
    ]);
    const result = exportProjectToEdl(makeProject([track]));
    expect(result.issues.map((issue) => issue.code)).toContain("dissolve-on-first-clip");
    expect(result.events).toBe(2);
    expect(result.edl).not.toContain(" D ");
  });
});

describe("edlFileName", () => {
  it("builds a safe filename", () => {
    expect(edlFileName("我的 项目/v1?")).toBe("我的-项目-v1.edl");
    expect(edlFileName("   ")).toBe("project.edl");
  });
});
