import { describe, expect, it } from "vitest";
import type { Template } from "@openreel/core";
import { buildTemplateBundle, buildTemplateManifest } from "./template-cloud-service";

const template = {
  id: "cloud-demo",
  name: "Cloud Demo",
  description: "vertical template",
  category: "tiktok",
  thumbnailUrl: null,
  previewUrl: null,
  createdAt: 1766707200000,
  modifiedAt: 1766707200000,
  settings: { width: 1080, height: 1920, frameRate: 30, sampleRate: 48000, channels: 2 },
  timeline: { tracks: [], subtitles: [], duration: 5, markers: [] },
  placeholders: [],
  tags: ["demo", "vertical"],
  author: "Creator",
  version: "1.2.0",
} as unknown as Template;

describe("template cloud bundle", () => {
  it("derives the canonical manifest from a Web Template", () => {
    expect(buildTemplateManifest(template)).toEqual({
      schemaVersion: 1,
      id: "cloud-demo",
      title: "Cloud Demo",
      version: "1.2.0",
      aspect: "9:16",
      source: "web-editor",
      license: "user-submitted",
      description: "vertical template",
      category: "tiktok",
      tags: ["demo", "vertical"],
      author: "Creator",
      preview: null,
      skills: [],
    });
  });

  it("wraps the template into the upload bundle shape with no preview payload", () => {
    const bundle = buildTemplateBundle(template);
    expect(bundle.formatVersion).toBe(1);
    expect(bundle.template).toBe(template);
    expect(bundle.preview).toBeNull();
    expect(bundle.skills).toEqual([]);
    expect(bundle.manifest.id).toBe("cloud-demo");
    expect(bundle.manifest.aspect).toBe("9:16");
  });

  it("defaults to 16:9 and anonymous author when metadata is missing", () => {
    const minimal = { ...template, settings: undefined, author: undefined, version: undefined } as unknown as Template;
    const manifest = buildTemplateManifest(minimal);
    expect(manifest.aspect).toBe("16:9");
    expect(manifest.author).toBe("匿名");
    expect(manifest.version).toBe("1.0.0");
  });
});
