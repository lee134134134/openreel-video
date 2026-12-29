import { describe, expect, it } from "vitest";
import {
  PROJECT_DOCUMENT_VERSION,
  ProjectDocumentError,
  assertProjectDocument,
  parseProjectDocument,
  parseProjectDocumentJson,
  validateProjectDocument,
} from "./project-document";

function validProject() {
  return {
    id: "p1",
    name: "Demo",
    createdAt: 1,
    modifiedAt: 2,
    settings: { width: 1280, height: 720, frameRate: 30, sampleRate: 48000, channels: 2 },
    mediaLibrary: {
      items: [
        {
          id: "m1",
          name: "clip.mp4",
          type: "video",
          metadata: { duration: 4, width: 1280, height: 720, frameRate: 30, codec: "h264", sampleRate: 48000, channels: 2, fileSize: 10 },
        },
      ],
    },
    timeline: {
      duration: 2,
      subtitles: [],
      markers: [],
      tracks: [
        {
          id: "t1",
          name: "Video",
          type: "video",
          locked: false,
          hidden: false,
          muted: false,
          solo: false,
          clips: [
            {
              id: "c1",
              mediaId: "m1",
              trackId: "t1",
              startTime: 0,
              duration: 2,
              inPoint: 0,
              outPoint: 2,
              volume: 1,
              effects: [],
              audioEffects: [],
              keyframes: [],
              transform: {
                position: { x: 0, y: 0 },
                scale: { x: 1, y: 1 },
                rotation: 0,
                anchor: { x: 0.5, y: 0.5 },
                opacity: 1,
              },
            },
          ],
          transitions: [],
        },
      ],
    },
    textClips: [],
  };
}

describe("project-document strict reader", () => {
  it("accepts wrapped and bare valid projects deterministically", () => {
    const wrapped = { version: PROJECT_DOCUMENT_VERSION, project: validProject() };
    const a = validateProjectDocument(wrapped);
    const b = validateProjectDocument(wrapped);
    expect(a.valid).toBe(true);
    expect(a.errors).toEqual([]);
    expect(b).toEqual(a);
    expect(validateProjectDocument(validProject()).valid).toBe(true);
    expect(() => assertProjectDocument(wrapped)).not.toThrow();
  });

  it("accepts and preserves a valid project-owned TTS take ledger", () => {
    const project = validProject() as any;
    project.aiStudio = {
      version: 1,
      tts: {
        version: 1,
        segments: [{
          segmentId: "segment-1",
          sourceRevision: "revision-1",
          currentTakeId: "take-1",
          acceptedTakeId: "take-1",
          updatedAt: 123,
        }],
        takes: [{
          segmentId: "segment-1",
          sourceRevision: "revision-1",
          takeId: "take-1",
          jobId: "job-1",
          reviewStatus: "accepted",
          reviewedAt: 122,
          uploadId: "upload-1",
          url: "/api/files/uploads/upload-1.mp3",
          durationSec: 2,
        }],
        assets: [{
          assetId: "tts:take-1",
          segmentId: "segment-1",
          sourceRevision: "revision-1",
          takeId: "take-1",
          jobId: "job-1",
          uploadId: "upload-1",
          mediaId: "m1",
          sha256: "a".repeat(64),
          byteSize: 4096,
          mimeType: "audio/mpeg",
          durationSec: 2,
          updatedAt: 123,
        }],
      },
    };

    const result = validateProjectDocument({ version: PROJECT_DOCUMENT_VERSION, project });
    expect(result.valid, result.errors.join("\n")).toBe(true);
    expect(result.document?.project.aiStudio).toEqual(project.aiStudio);
  });

  it("reports invalid TTS review and asset manifest fields with JSON paths", () => {
    const project = validProject() as any;
    project.aiStudio = {
      version: 1,
      tts: {
        version: 1,
        segments: [],
        takes: [{
          segmentId: "segment-1",
          sourceRevision: "revision-1",
          takeId: "take-1",
          jobId: "job-1",
          reviewStatus: "approved",
        }],
        assets: [{
          assetId: "tts:take-1",
          segmentId: "segment-1",
          sourceRevision: "revision-1",
          takeId: "take-1",
          jobId: "job-1",
          sha256: "not-a-sha256",
          updatedAt: 123,
        }],
      },
    };

    const result = validateProjectDocument(project);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.path)).toContain("$.project.aiStudio.tts.takes[0].reviewStatus");
    expect(result.issues.map((issue) => issue.path)).toContain("$.project.aiStudio.tts.assets[0].sha256");
  });

  it("reports JSON-syntax failures with line/column diagnostics", () => {
    const bad = '{\n  "version": "1.2.0",\n  "project": { "id": }\n}';
    const result = parseProjectDocument(bad);
    expect(result.valid).toBe(false);
    expect(result.issues[0].code).toBe("invalid-json");
    expect(result.errors[0]).toMatch(/line 3/);
    expect(() => parseProjectDocumentJson("{", { label: "Project file" })).toThrow(ProjectDocumentError);
  });

  it("reports missing and invalid nested fields with JSON paths", () => {
    const project = validProject() as any;
    delete project.timeline.tracks[0].clips[0].transform;
    project.mediaLibrary.items[0].metadata.duration = "four";
    const result = validateProjectDocument(project);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.path)).toContain("$.project.timeline.tracks[0].clips[0].transform");
    expect(result.issues.map((issue) => issue.path)).toContain("$.project.mediaLibrary.items[0].metadata.duration");
  });

  it("detects duplicate ids, unknown media and inconsistent ranges", () => {
    const project = validProject() as any;
    project.timeline.tracks[0].clips.push({ ...project.timeline.tracks[0].clips[0] });
    project.timeline.tracks[0].clips[1].mediaId = "missing";
    const result = validateProjectDocument(project);
    expect(result.valid).toBe(false);
    expect(result.issues.some((issue) => issue.code === "duplicate-id")).toBe(true);
    expect(result.issues.some((issue) => issue.code === "unknown-reference" && issue.message.includes("missing"))).toBe(true);

    const range = validProject() as any;
    range.timeline.tracks[0].clips[0].outPoint = 9;
    const rangeResult = validateProjectDocument(range);
    expect(rangeResult.issues.some((issue) => issue.path.endsWith(".outPoint"))).toBe(true);
  });

  it("rejects unsupported versions and future reader requirements", () => {
    const future = validateProjectDocument({ version: "9.0.0", project: validProject() });
    expect(future.valid).toBe(false);
    expect(future.issues[0].code).toBe("unsupported-version");
    const reader = validateProjectDocument({ version: PROJECT_DOCUMENT_VERSION, minimumReaderVersion: "9.0.0", project: validProject() });
    expect(reader.valid).toBe(false);
    expect(reader.issues.some((issue) => issue.code === "reader-incompatible")).toBe(true);
  });

  it("migrates legacy 1.0.0 documents (assets -> mediaLibrary, missing arrays)", () => {
    const legacyProject = validProject() as any;
    legacyProject.assets = legacyProject.mediaLibrary.items;
    delete legacyProject.mediaLibrary;
    legacyProject.timeline.subtitles = undefined;
    legacyProject.timeline.markers = undefined;
    legacyProject.timeline.tracks[0].transitions = undefined;
    const legacy = { version: "1.0.0", project: legacyProject };
    const result = validateProjectDocument(legacy);
    expect(result.valid, result.errors.join("\n")).toBe(true);
    expect(result.version).toBe(PROJECT_DOCUMENT_VERSION);
    expect(result.migrationsApplied).toEqual(["1.0.0->1.1.0", "1.1.0->1.2.0"]);
    expect(result.document?.project.mediaLibrary).toBeTruthy();
    expect(result.warnings.some((warning) => warning.includes("Migrated"))).toBe(true);
    // Migration must not mutate the caller's object.
    expect((legacyProject as any).assets).toBeTruthy();
  });

  it("enforces the byte limit for JSON text", () => {
    expect(() => parseProjectDocumentJson(" ".repeat(101), { maxBytes: 100, label: "Doc" })).toThrow(/Doc exceeds/);
  });
});
