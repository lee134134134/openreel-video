import { run } from "./ffmpeg.utils";

export type BgmMood = "calm" | "uplifting" | "cinematic";

const MOOD: Record<BgmMood, { freq: number; tempo: number; filter: string; vol: number }> = {
  calm: { freq: 220, tempo: 0.85, filter: "lowpass=f=1800,tremolo=f=0.3:d=0.12,aecho=0.8:0.7:300|500:0.25|0.15", vol: 0.12 },
  uplifting: { freq: 330, tempo: 1.05, filter: "lowpass=f=3200,aecho=0.8:0.7:250|420:0.2|0.12", vol: 0.12 },
  cinematic: { freq: 110, tempo: 0.8, filter: "lowpass=f=2200,tremolo=f=0.2:d=0.18,aecho=0.8:0.75:500|800:0.35|0.2", vol: 0.14 },
};

export async function generateBgmTrack(options: {
  output: string;
  durationSec: number;
  mood: BgmMood;
  volume?: number;
}): Promise<void> {
  const preset = MOOD[options.mood];
  const duration = Math.max(3, Math.min(600, options.durationSec));
  const vol = Math.max(0.02, Math.min(0.8, options.volume ?? preset.vol));
  // royalty-free procedural ambient bed (no external assets)
  const f = preset.freq;
  const filter = [
    `[0:a]volume=${vol},${preset.filter},atrim=0:${duration},afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, duration - 1.5)}:d=1.5[a0]`,
    `[1:a]volume=${vol * 0.35},lowpass=f=1200,atrim=0:${duration}[a1]`,
    `[a0][a1]amix=inputs=2:duration=first:dropout_transition=2,aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo[a]`,
  ].join(";");
  const res = await run([
    "-y",
    "-f", "lavfi", "-i", `sine=frequency=${f}:sample_rate=48000:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=${f * 1.5}:sample_rate=48000:duration=${duration}`,
    "-filter_complex", filter,
    "-map", "[a]",
    "-c:a", "pcm_s16le",
    options.output,
  ], { command: process.env.FFMPEG_PATH || "ffmpeg", timeoutSec: 180 });
  if (res.code !== 0) throw new Error(`BGM generation failed: ${res.stderr}`);
}
