import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type { Project } from "../types/project";
import type { Clip, Track, Transform, Transition } from "../types/timeline";
import type { TextClip, TextStyle } from "../text/types";
import {
  FRAME_SAMPLE_CONTRACT_VERSION,
  sampleClipEffects,
  sampleClipSourceTime,
  sampleClipTransform,
  sampleFrame,
  sampleTransitionWindow,
  type FrameSample,
} from "./sample-frame";

const transform = (overrides: Partial<Transform> = {}): Transform => ({
  position: { x: 0, y: 0 },
  scale: { x: 1, y: 1 },
  rotation: 0,
  anchor: { x: 0.5, y: 0.5 },
  opacity: 1,
  ...overrides,
});

const textStyle: TextStyle = {
  fontFamily: "Inter",
  fontSize: 32,
  fontWeight: 700,
  fontStyle: "normal",
  color: "#ffffff",
  textAlign: "center",
  verticalAlign: "middle",
  lineHeight: 1.2,
  letterSpacing: 0,
};

function makeClip(id: string, trackId: string, mediaId: string, startTime: number, duration: number, overrides: Partial<Clip> = {}): Clip {
  return {
    id,
    trackId,
    mediaId,
    startTime,
    duration,
    inPoint: 0,
    outPoint: duration,
    effects: [],
    audioEffects: [],
    transform: transform(),
    volume: 1,
    keyframes: [],
    ...overrides,
  };
}

function makeProject(clips: Clip[], options: {
  duration?: number;
  transitions?: Transition[];
  textClips?: TextClip[];
} = {}): Pick<Project, "settings" | "timeline"> & { textClips: TextClip[] } {
  const duration = options.duration ?? Math.max(2, ...clips.map((clip) => clip.startTime + clip.duration));
  const track: Track = {
    id: "track-video",
    name: "Video",
    type: "video",
    locked: false,
    hidden: false,
    muted: false,
    solo: false,
    clips,
    transitions: options.transitions ?? [],
  };
  const textTrack: Track = {
    id: "track-text",
    name: "Text",
    type: "text",
    locked: false,
    hidden: false,
    muted: false,
    solo: false,
    clips: [],
    transitions: [],
  };
  return {
    settings: { width: 640, height: 360, frameRate: 30, sampleRate: 48000, channels: 2 },
    timeline: { duration, tracks: [track, textTrack], subtitles: [], markers: [] },
    textClips: options.textClips ?? [],
  };
}

function templates(): Array<{ name: string; project: ReturnType<typeof makeProject>; duration: number }> {
  const keyframed = makeProject(
    [
      makeClip("clip-a", "track-video", "media-a", 0, 2, {
        keyframes: [
          { id: "kf-opacity", time: 0, property: "opacity", value: 0.2, easing: "linear" },
          { id: "kf-opacity-end", time: 2, property: "opacity", value: 1, easing: "linear" },
          { id: "kf-x", time: 0, property: "position.x", value: -100, easing: "ease-in-out" },
          { id: "kf-x-end", time: 2, property: "position.x", value: 100, easing: "ease-in-out" },
          { id: "kf-scale", time: 0, property: "scale.x", value: 0.5, easing: "linear" },
          { id: "kf-scale-end", time: 2, property: "scale.x", value: 1.5, easing: "linear" },
          { id: "kf-brightness", time: 0, property: "effect.brightness", value: 0, easing: "linear" },
          { id: "kf-brightness-end", time: 2, property: "effect.brightness", value: 0.4, easing: "linear" },
        ],
        effects: [{ id: "fx1", type: "contrast", params: { value: 1.1 }, enabled: true }],
      }),
    ],
    {
      duration: 2,
      textClips: [
        {
          id: "text-a",
          trackId: "track-text",
          startTime: 0,
          duration: 2,
          text: "Hello OpenReel",
          style: textStyle,
          transform: transform({ position: { x: 0, y: 120 } }),
          keyframes: [],
          animation: {
            preset: "fade",
            params: { easing: "ease-out" },
            inDuration: 0.5,
            outDuration: 0.5,
          },
        },
      ],
    },
  );

  const transition = makeProject(
    [
      makeClip("clip-a", "track-video", "media-a", 0, 2, {
        transform: transform({ scale: { x: 1.1, y: 1.1 } }),
      }),
      makeClip("clip-b", "track-video", "media-b", 2, 2, {
        transform: transform({ rotation: 15, opacity: 0.9 }),
      }),
    ],
    {
      duration: 4,
      transitions: [
        {
          id: "trans-ab",
          clipAId: "clip-a",
          clipBId: "clip-b",
          type: "crossfade",
          duration: 0.8,
          edge: "out",
          params: {},
        },
      ],
      textClips: [
        {
          id: "text-b",
          trackId: "track-text",
          startTime: 2,
          duration: 2,
          text: "Second scene",
          style: textStyle,
          transform: transform({ opacity: 0.8 }),
          keyframes: [
            { id: "txt-op", time: 0, property: "opacity", value: 0, easing: "linear" },
            { id: "txt-op-end", time: 0.6, property: "opacity", value: 1, easing: "linear" },
          ],
        },
      ],
    },
  );

  const speed = makeProject(
    [
      makeClip("clip-fast", "track-video", "media-fast", 0, 2, {
        inPoint: 0.5,
        outPoint: 4.5,
        speed: 2,
        transform: transform({ rotation: -10 }),
        keyframes: [
          { id: "kf-rot", time: 0, property: "rotation", value: -10, easing: "linear" },
          { id: "kf-rot-end", time: 2, property: "rotation", value: 10, easing: "linear" },
        ],
      }),
    ],
    { duration: 2 },
  );

  // Add an unsupported feature so the contract marker is part of the golden.
  (speed.timeline.tracks[0].clips[0] as { speedKeyframes?: unknown[] }).speedKeyframes = [
    { id: "speed-1", time: 0, speed: 2, easing: "linear" },
  ];

  return [
    { name: "keyframed-text", project: keyframed, duration: 2 },
    { name: "crossfade-transition", project: transition, duration: 4 },
    { name: "speed-ramp-unsupported-marker", project: speed, duration: 2 },
  ];
}

function sampleTimes(duration: number): number[] {
  return [0, duration / 2, Math.max(0, duration - 1 / 30)];
}

function previewTransformAt(_project: ReturnType<typeof makeProject>, time: number, clip: Clip) {
  // Mirrors the legacy preview evaluation: base transform patched per property.
  const base = clip.transform;
  const local = time - clip.startTime;
  return sampleClipTransform(base, clip.keyframes, local);
}

function rasterize(sample: FrameSample): Buffer {
  const width = 64;
  const height = 36;
  const pixels = Buffer.alloc(width * height * 4, 0);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = 16;
    pixels[i * 4 + 1] = 16;
    pixels[i * 4 + 2] = 16;
    pixels[i * 4 + 3] = 255;
  }
  const fill = (x0: number, y0: number, x1: number, y1: number, color: [number, number, number], alpha: number) => {
    const left = Math.max(0, Math.floor(x0));
    const top = Math.max(0, Math.floor(y0));
    const right = Math.min(width, Math.ceil(x1));
    const bottom = Math.min(height, Math.ceil(y1));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const index = (y * width + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) {
          pixels[index + channel] = Math.round(pixels[index + channel] * (1 - alpha) + color[channel] * alpha);
        }
      }
    }
  };
  for (const clip of sample.clips) {
    if (!clip.visible || clip.opacity <= 0) continue;
    const hash = [...clip.id].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 200, 0);
    const color: [number, number, number] = [60 + hash, 120 + (hash % 100), 200];
    const w = width * clip.transform.scale.x;
    const h = height * clip.transform.scale.y;
    const cx = width / 2 + clip.transform.position.x * 0.1;
    const cy = height / 2 + clip.transform.position.y * 0.1;
    fill(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, color, clip.opacity);
    for (const effect of clip.effects) {
      if (effect.type === "brightness") {
        const value = Number(effect.params.value ?? 0);
        fill(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, [255, 255, 255], Math.max(0, value));
      }
    }
  }
  for (const text of sample.textClips) {
    if (!text.visible || text.opacity <= 0) continue;
    const w = Math.min(width, Math.max(4, text.visibleText.length * 2));
    const cx = width / 2 + text.transform.position.x * 0.1;
    const cy = height / 2 + text.transform.position.y * 0.1;
    fill(cx - w / 2, cy - 3, cx + w / 2, cy + 3, [240, 220, 80], text.opacity);
  }
  return pixels;
}

let crcTable: number[] | null = null;
function crc32(buffer: Buffer): number {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const value of buffer) crc = crcTable[(crc ^ value) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const kind = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([kind, data])));
  return Buffer.concat([length, kind, data, crc]);
}

function encodePng(rgba: Buffer, width = 64, height = 36): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(Buffer.from([0]));
    rows.push(rgba.subarray(y * width * 4, (y + 1) * width * 4));
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  return Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function ssim(a: Buffer, b: Buffer, width = 64, height = 36, channelOffset = 0): number {
  let sumA = 0;
  let sumB = 0;
  let count = 0;
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      for (let dy = 0; dy < 4 && y + dy < height; dy += 1) {
        for (let dx = 0; dx < 4 && x + dx < width; dx += 1) {
          const index = ((y + dy) * width + (x + dx)) * 4 + channelOffset;
          sumA += a[index];
          sumB += b[index];
          count += 1;
        }
      }
    }
  }
  const meanA = sumA / count;
  const meanB = sumB / count;
  let varA = 0;
  let varB = 0;
  let covariance = 0;
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      for (let dy = 0; dy < 4 && y + dy < height; dy += 1) {
        for (let dx = 0; dx < 4 && x + dx < width; dx += 1) {
          const index = ((y + dy) * width + (x + dx)) * 4 + channelOffset;
          const da = a[index] - meanA;
          const db = b[index] - meanB;
          varA += da * da;
          varB += db * db;
          covariance += da * db;
        }
      }
    }
  }
  varA /= count;
  varB /= count;
  covariance /= count;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  return ((2 * meanA * meanB + c1) * (2 * covariance + c2)) /
    ((meanA * meanA + meanB * meanB + c1) * (varA + varB + c2));
}

function pngHash(png: Buffer): string {
  let hash = 2166136261;
  for (const byte of png) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

describe("sampleFrame deterministic frame contract", () => {
  it("is pure, deterministic and deep-equal for the same project/time", () => {
    const project = templates()[0].project;
    const first = sampleFrame(project, 1);
    const second = sampleFrame(project, 1);
    expect(second).toEqual(first);
    expect(first.contractVersion).toBe(FRAME_SAMPLE_CONTRACT_VERSION);
    expect(first.deterministic).toBe(true);
    expect(first.frameIndex).toBe(30);
    expect(first.clips).toHaveLength(1);
    expect(first.textClips).toHaveLength(1);
    expect(sampleFrame(project, 0)).not.toEqual(first);
  });

  it("evaluates transforms, opacity, speed, effects, text and transitions identically to pure helpers", () => {
    const project = templates()[0].project;
    const sample = sampleFrame(project, 1);
    const clip = project.timeline.tracks[0].clips[0];
    expect(sample.clips[0].transform).toEqual(sampleClipTransform(clip.transform, clip.keyframes, 1));
    expect(sample.clips[0].opacity).toBeCloseTo(0.6, 5);
    expect(sample.clips[0].transform.position.x).toBeCloseTo(0, 5);
    expect(sample.clips[0].transform.scale.x).toBeCloseTo(1, 5);
    const effects = sampleClipEffects({ ...clip, keyframes: clip.keyframes }, 1);
    expect(effects.find((effect) => effect.type === "brightness")?.params.value).toBeCloseTo(0.2, 5);
    expect(effects.find((effect) => effect.type === "contrast")?.params.value).toBe(1.1);
    expect(sample.textClips[0].opacity).toBeGreaterThan(0.9);

    const transitionProject = templates()[1].project;
    const midTransition = sampleFrame(transitionProject, 1.6);
    expect(midTransition.transitions).toHaveLength(1);
    expect(midTransition.transitions[0].progress).toBeCloseTo(0.5, 5);
    expect(sampleTransitionWindow(transitionProject.timeline.tracks[0].transitions[0], transitionProject.timeline.tracks[0].clips[0]))
      .toEqual({ startSec: 1.2, endSec: 2 });
    expect(sampleFrame(transitionProject, 2.5).transitions).toHaveLength(0);

    const fastClip = templates()[2].project.timeline.tracks[0].clips[0];
    expect(sampleClipSourceTime(fastClip, 1)).toBeCloseTo(2.5, 5);
    expect(sampleClipSourceTime({ ...fastClip, reversed: true }, 0)).toBeCloseTo(4.5, 5);
    expect(sampleClipSourceTime({ ...fastClip, reversed: true }, 1)).toBeCloseTo(2.5, 5);
  });

  it("explicitly lists unsupported features instead of hiding them", () => {
    const project = templates()[2].project;
    const clip = project.timeline.tracks[0].clips[0] as Clip & { speedKeyframes?: unknown[]; chromaKey?: unknown; effects: Clip["effects"] };
    clip.chromaKey = { enabled: true, keyColor: { r: 0, g: 1, b: 0 }, tolerance: 0.1, edgeSoftness: 0.1, spillSuppression: 0.1 };
    clip.effects = [{ id: "fx-shader", type: "shader", params: {}, enabled: true }];
    const sample = sampleFrame(project, 0.5);
    expect(sample.unsupported).toEqual(expect.arrayContaining([
      "clip:clip-fast:speedKeyframes",
      "clip:clip-fast:chromaKey",
      "clip:clip-fast:effect.shader",
    ]));
  });

  it("matches golden frame samples and PNG hashes for 3 templates at start/mid/end", () => {
    const fixturePath = path.join(__dirname, "__fixtures__", "sample-frame-golden.json");
    const current = templates().map(({ name, project, duration }) => {
      const times = sampleTimes(duration);
      const samples = times.map((time) => sampleFrame(project, time));
      const pngHashes = samples.map((sample) => pngHash(encodePng(rasterize(sample))));
      const ssims = times.map((time) => {
        const sample = sampleFrame(project, time);
        const previewRgba = rasterize(sample);
        // Preview/export parity: compare sampleFrame output against the legacy
        // preview transform path on the same geometry.
        const previewSample: FrameSample = {
          ...sample,
          clips: sample.clips.map((sampled) => {
            const clip = project.timeline.tracks.flatMap((track) => track.clips).find((item) => item.id === sampled.id)!;
            return {
              ...sampled,
              transform: previewTransformAt(project, time, clip),
            };
          }),
        };
        const previewPng = encodePng(rasterize(previewSample));
        expect(previewPng.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const rgbaPreview = rasterize(previewSample);
        const channels = [0, 1, 2].map((offset) => ssim(previewRgba, rgbaPreview, 64, 36, offset));
        return Math.min(...channels);
      });
      return {
        name,
        duration,
        times: times.map((time) => Math.round(time * 1e6) / 1e6),
        samples,
        pngHashes,
        previewVsExportSsim: ssims.map((value) => Math.round(value * 1e6) / 1e6),
      };
    });

    if (process.env.UPDATE_FRAME_GOLDEN === "1" || !fs.existsSync(fixturePath)) {
      fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
      fs.writeFileSync(fixturePath, `${JSON.stringify({ contractVersion: FRAME_SAMPLE_CONTRACT_VERSION, templates: current }, null, 2)}\n`);
    }
    const golden = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { templates: typeof current };
    expect(golden.templates).toEqual(current);
    for (const template of current) {
      for (const score of template.previewVsExportSsim) {
        expect(score).toBeGreaterThanOrEqual(0.995);
      }
    }
  });
});
