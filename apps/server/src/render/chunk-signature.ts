/**
 * Resume support for long FFmpeg render jobs.
 *
 * A chunk is identified by a signature derived from:
 *   - the render settings (dimensions, fps, segments, subtitles, loudness …)
 *   - the version of the signature algorithm
 *   - size + mtime + content hash of every input file
 *
 * If any input or setting changes, the signature changes and the runner
 * discards previously completed chunks instead of stitching stale footage.
 */
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";

export const CHUNK_SIGNATURE_VERSION = "render-chunk-v1";

export interface FileFingerprint {
  path: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export interface RenderChunkRecord {
  index: number;
  startSec: number;
  endSec: number;
  /** Relative file name inside the chunk directory (e.g. chunk-000.mp4). */
  file: string;
  status: "done";
  /** Measured duration when available (seconds). */
  durationSec?: number;
}

export interface RenderChunkManifest {
  version: 1;
  jobId: string;
  kind: string;
  signature: string;
  chunkSeconds: number;
  totalChunks: number;
  chunks: RenderChunkRecord[];
}

export interface RenderChunkPaths {
  dir: string;
  manifest: string;
}

export function chunkPaths(jobsDir: string, jobId: string): RenderChunkPaths {
  const dir = path.join(jobsDir, `${jobId}-chunks`);
  return { dir, manifest: path.join(dir, "manifest.json") };
}

/** Stable JSON with object keys sorted, so settings hashing is deterministic. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function fingerprintFile(filePath: string): Promise<FileFingerprint> {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return { path: filePath, exists: false, size: 0, mtimeMs: 0, sha256: "missing" };
    }
    const digest = await sha256File(filePath).catch(() => "unreadable");
    return {
      path: filePath,
      exists: true,
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      sha256: digest,
    };
  } catch {
    return { path: filePath, exists: false, size: 0, mtimeMs: 0, sha256: "missing" };
  }
}

/**
 * Compute the stable chunk signature for a render job. Inputs are deduped and
 * sorted so reordering payload keys never invalidates completed chunks.
 */
export async function computeChunkSignature(
  kind: string,
  settings: Record<string, unknown>,
  inputFiles: string[],
): Promise<{ signature: string; inputs: FileFingerprint[]; settingsHash: string }> {
  const uniqueInputs = Array.from(new Set(inputFiles.filter(Boolean))).sort();
  const inputs = await Promise.all(uniqueInputs.map((file) => fingerprintFile(file)));
  const settingsHash = createHash("sha256")
    .update(stableStringify({ version: CHUNK_SIGNATURE_VERSION, kind, settings }))
    .digest("hex");
  const signature = createHash("sha256")
    .update(stableStringify({ settingsHash, inputs }))
    .digest("hex");
  return { signature, inputs, settingsHash };
}

export function readChunkManifest(dir: string): RenderChunkManifest | undefined {
  const file = path.join(dir, "manifest.json");
  try {
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RenderChunkManifest>;
    if (!parsed || parsed.version !== 1 || typeof parsed.signature !== "string") return undefined;
    if (!Array.isArray(parsed.chunks)) return undefined;
    return parsed as RenderChunkManifest;
  } catch {
    return undefined;
  }
}

export function writeChunkManifest(dir: string, manifest: RenderChunkManifest): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "manifest.json");
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2));
  fs.renameSync(temporary, target);
}

/** Remove stale `.part` files and incomplete chunk files that are not in the valid list. */
export function cleanChunkDirectory(dir: string, keepFiles: Set<string>): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "manifest.json") continue;
    if (entry.includes(".part") || (!keepFiles.has(entry) && /^chunk-\d+\./.test(entry))) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
}

export function isUsableChunkFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export class ChunkNotReadyError extends Error {}
