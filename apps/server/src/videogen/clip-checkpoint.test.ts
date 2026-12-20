import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VideogenClip } from "@openreel/plugin-sdk";
import { readClipCheckpoint, writeClipCheckpoint } from "./clip-checkpoint";

const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

function tempCheckpoint(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-checkpoint-"));
  temporary.push(dir);
  return path.join(dir, "clips.json");
}

function clip(index: number): VideogenClip {
  return {
    sceneIndex: index,
    mediaPath: `/tmp/scene-${index}.mp4`,
    kind: "video",
    durationSec: 2,
    subtitle: `镜头 ${index}`,
    placeholder: false,
    kind_meta: {},
  };
}

describe("video clip checkpoint", () => {
  it("returns an empty map when the job has not produced a clip yet", () => {
    expect(readClipCheckpoint(tempCheckpoint())).toEqual({});
  });

  it("publishes atomically without leaving a .part file", () => {
    const file = tempCheckpoint();
    writeClipCheckpoint(file, { "0": clip(0), "1": clip(1) });

    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.part`)).toBe(false);
    const restored = readClipCheckpoint(file);
    expect(Object.keys(restored).sort()).toEqual(["0", "1"]);
    expect(restored["0"].mediaPath).toBe("/tmp/scene-0.mp4");
  });

  it("quarantines a truncated checkpoint instead of failing the resume", () => {
    const file = tempCheckpoint();
    fs.writeFileSync(file, '{"0":');

    expect(readClipCheckpoint(file)).toEqual({});
    const names = fs.readdirSync(path.dirname(file));
    expect(names.some((name) => name.startsWith("clips.json.corrupt-"))).toBe(true);
  });
});
