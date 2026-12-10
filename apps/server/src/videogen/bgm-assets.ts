import * as fs from "node:fs";
import * as path from "node:path";
import { generateBgmTrack, type BgmMood } from "../render/bgm";

/**
 * Resolve a BGM reference to a local file. Supports:
 * - "none" / empty: no bgm
 * - "calm"|"uplifting"|"cinematic": generate a royalty-free procedural track
 * - absolute/relative path or /api/files/...: use existing file
 */
export async function resolveBgm(
  ref: string | undefined,
  outDir: string,
  durationSec: number,
): Promise<string | undefined> {
  const raw = String(ref ?? "").trim();
  if (!raw || raw === "none") return undefined;
  const moods: BgmMood[] = ["calm", "uplifting", "cinematic"];
  if (moods.includes(raw as BgmMood)) {
    const out = path.join(outDir, `bgm-${raw}.wav`);
    await generateBgmTrack({ output: out, durationSec: Math.max(4, durationSec), mood: raw as BgmMood, volume: 0.16 });
    return out;
  }
  // local path passthrough
  const local = raw.startsWith("/api/files/") ? raw.replace(/^\/api\/files\//, "") : raw;
  const abs = path.isAbsolute(local) ? local : path.resolve(local);
  if (fs.existsSync(abs)) return abs;
  // fallback: default calm
  const out = path.join(outDir, "bgm-calm.wav");
  await generateBgmTrack({ output: out, durationSec: Math.max(4, durationSec), mood: "calm", volume: 0.16 });
  return out;
}
