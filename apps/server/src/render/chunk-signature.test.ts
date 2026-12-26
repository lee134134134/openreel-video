import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  chunkPaths,
  cleanChunkDirectory,
  computeChunkSignature,
  isUsableChunkFile,
  readChunkManifest,
  stableStringify,
  writeChunkManifest,
  type RenderChunkManifest,
} from "./chunk-signature";

const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-chunk-"));
  temporary.push(dir);
  return dir;
}

describe("render chunk signature", () => {
  it("is stable across key order and input order, but changes with settings or input bytes", async () => {
    const dir = tempDir();
    const a = path.join(dir, "a.bin");
    const b = path.join(dir, "b.bin");
    fs.writeFileSync(a, "alpha");
    fs.writeFileSync(b, "beta");
    const one = await computeChunkSignature("assembly", { fps: 30, width: 320 }, [b, a, b]);
    const two = await computeChunkSignature("assembly", { width: 320, fps: 30 }, [a, b]);
    expect(one.signature).toBe(two.signature);
    expect(one.inputs.map((item) => item.path)).toEqual([a, b]);

    const changedSettings = await computeChunkSignature("assembly", { fps: 24, width: 320 }, [a, b]);
    expect(changedSettings.signature).not.toBe(one.signature);

    fs.writeFileSync(a, "alpha-changed");
    const changedInput = await computeChunkSignature("assembly", { fps: 30, width: 320 }, [a, b]);
    expect(changedInput.signature).not.toBe(one.signature);
  });

  it("stableStringify ignores undefined object fields and sorts keys", () => {
    expect(stableStringify({ b: 1, a: 2, c: undefined })).toBe('{"a":2,"b":1}');
    expect(stableStringify([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
  });

  it("round-trips manifests and cleans stale chunk/part files", () => {
    const dir = tempDir();
    const paths = chunkPaths(dir, "job-1");
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(paths.dir, "chunk-000.mp4"), "ok");
    fs.writeFileSync(path.join(paths.dir, "chunk-001.mp4.part.mp4"), "half");
    fs.writeFileSync(path.join(paths.dir, "chunk-002.mp4"), "stale");
    const manifest: RenderChunkManifest = {
      version: 1,
      jobId: "job-1",
      kind: "assembly",
      signature: "sig",
      chunkSeconds: 10,
      totalChunks: 2,
      chunks: [{ index: 0, startSec: 0, endSec: 1, file: "chunk-000.mp4", status: "done", durationSec: 1 }],
    };
    writeChunkManifest(paths.dir, manifest);
    expect(readChunkManifest(paths.dir)).toEqual(manifest);
    expect(isUsableChunkFile(path.join(paths.dir, "chunk-000.mp4"))).toBe(true);
    expect(isUsableChunkFile(path.join(paths.dir, "chunk-001.mp4.part.mp4"))).toBe(true);

    cleanChunkDirectory(paths.dir, new Set(["chunk-000.mp4"]));
    expect(fs.existsSync(path.join(paths.dir, "chunk-000.mp4"))).toBe(true);
    expect(fs.existsSync(path.join(paths.dir, "chunk-001.mp4.part.mp4"))).toBe(false);
    expect(fs.existsSync(path.join(paths.dir, "chunk-002.mp4"))).toBe(false);
    expect(fs.existsSync(paths.manifest)).toBe(true);
    // A broken manifest is ignored instead of crashing resume.
    fs.writeFileSync(paths.manifest, "{not json");
    expect(readChunkManifest(paths.dir)).toBeUndefined();
  });
});
