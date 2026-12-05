/**
 * Desktop local cache for media probe/waveform/thumbnails.
 * Uses Electron fs IPC and app.getPaths() cache directories.
 * Falls back gracefully when not running in desktop.
 */
import type { OpenReelMediaProbeResult } from "../types/global";

type CacheKind = "media" | "waveform" | "thumbnail";

function isDesktop(): boolean {
  return typeof window !== "undefined" && !!window.openreel?.getPaths;
}

async function getCacheRoot(kind: CacheKind): Promise<string | null> {
  if (!isDesktop()) return null;
  try {
    const paths = await window.openreel!.getPaths();
    const root =
      kind === "media" ? paths.mediaCache : kind === "waveform" ? paths.waveformCache : paths.thumbnailCache;
    await window.openreel!.fs.ensureDir(root);
    return root;
  } catch {
    return null;
  }
}

function safeKey(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
}

async function writeJson(kind: CacheKind, key: string, value: unknown): Promise<void> {
  const root = await getCacheRoot(kind);
  if (!root) return;
  try {
    await window.openreel!.fs.writeFile(`${root}/${safeKey(key)}.json`, JSON.stringify(value));
  } catch (err) {
    console.warn(`[desktop-media-cache] write ${kind} failed`, err);
  }
}

async function readJson<T>(kind: CacheKind, key: string): Promise<T | null> {
  const root = await getCacheRoot(kind);
  if (!root) return null;
  try {
    const raw = await window.openreel!.fs.readFile(`${root}/${safeKey(key)}.json`);
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function cacheMediaProbe(filePath: string, probe: OpenReelMediaProbeResult): Promise<void> {
  await writeJson("media", `${filePath}.probe`, { version: 1, filePath, probe, cachedAt: Date.now() });
}

export async function readCachedMediaProbe(filePath: string): Promise<OpenReelMediaProbeResult | null> {
  const parsed = await readJson<{ version: number; probe?: OpenReelMediaProbeResult }>("media", `${filePath}.probe`);
  return parsed?.version === 1 && parsed.probe ? parsed.probe : null;
}

export async function cacheWaveform(filePath: string, waveform: { peaks: number[]; duration?: number; sampleRate?: number }): Promise<void> {
  await writeJson("waveform", `${filePath}.waveform`, { version: 1, filePath, waveform, cachedAt: Date.now() });
}

export async function readCachedWaveform(filePath: string): Promise<{ peaks: number[]; duration?: number; sampleRate?: number } | null> {
  const parsed = await readJson<{ version: number; waveform?: { peaks: number[]; duration?: number; sampleRate?: number } }>("waveform", `${filePath}.waveform`);
  return parsed?.version === 1 && parsed.waveform ? parsed.waveform : null;
}

export async function cacheThumbnails(filePath: string, thumbnails: Array<{ timestamp: number; url: string }>): Promise<void> {
  await writeJson("thumbnail", `${filePath}.thumbs`, { version: 1, filePath, thumbnails, cachedAt: Date.now() });
}

export async function readCachedThumbnails(filePath: string): Promise<Array<{ timestamp: number; url: string }> | null> {
  const parsed = await readJson<{ version: number; thumbnails?: Array<{ timestamp: number; url: string }> }>("thumbnail", `${filePath}.thumbs`);
  return parsed?.version === 1 && Array.isArray(parsed.thumbnails) ? parsed.thumbnails : null;
}
