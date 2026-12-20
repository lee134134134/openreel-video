import * as fs from "node:fs";
import * as path from "node:path";
import type { VideogenClip } from "@openreel/plugin-sdk";

/** Per-scene result of a video job, keyed by scene index. */
export type ClipCheckpoint = Record<string, VideogenClip>;

/**
 * Read the resume checkpoint. A missing file means "nothing finished yet"; a
 * truncated/corrupt file (crash during an old non-atomic write, disk full) is
 * moved aside so the job can rebuild it instead of failing forever.
 */
export function readClipCheckpoint(file: string): ClipCheckpoint {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as ClipCheckpoint;
  } catch {
    const quarantine = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, quarantine);
    } catch {
      // Best effort: the next write replaces the broken file anyway.
    }
    return {};
  }
}

/**
 * Atomically replace the checkpoint: write + fsync a sibling `.part` file,
 * then rename it over the real path. A crash can only leave the temporary
 * file behind; the previous valid checkpoint stays readable for the resume.
 */
export function writeClipCheckpoint(file: string, checkpoint: ClipCheckpoint): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  const fd = fs.openSync(part, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(checkpoint));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(part, file);
}
