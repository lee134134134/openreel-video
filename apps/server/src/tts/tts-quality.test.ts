import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inspectAudio, validateMergedAudio, validateSegment } from "./tts-quality";

let workDir = "";

afterEach(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
});

/** Write a mono PCM WAV: a sine tone at `amplitude`, or silence when 0. */
function writeWav(name: string, seconds: number, amplitude: number, rate = 16_000): string {
  workDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "tts-quality-"));
  const samples = Math.max(1, Math.floor(seconds * rate));
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = amplitude === 0 ? 0 : Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude * 32767);
    buffer.writeInt16LE(value, 44 + i * 2);
  }
  const file = path.join(workDir, name);
  fs.writeFileSync(file, buffer);
  return file;
}

describe("tts-quality", () => {
  it("accepts an audible segment whose duration fits the text", async () => {
    const file = writeWav("ok.wav", 2, 0.3);
    const check = validateSegment(await inspectAudio(file), { textChars: 30 });
    expect(check.ok).toBe(true);
    expect(check.issues).toEqual([]);
    expect(check.inspection.meanVolumeDb).toBeLessThan(-5);
  }, 30_000);

  it("rejects silence even when the duration is plausible", async () => {
    const file = writeWav("silent.wav", 2, 0);
    const check = validateSegment(await inspectAudio(file), { textChars: 30 });
    expect(check.ok).toBe(false);
    expect(check.issues.map((issue) => issue.code)).toContain("silent");
  }, 30_000);

  it("rejects a segment that is far too short for its text (truncation)", async () => {
    const file = writeWav("short.wav", 0.3, 0.3);
    const check = validateSegment(await inspectAudio(file), { textChars: 200 });
    expect(check.ok).toBe(false);
    expect(check.issues.map((issue) => issue.code)).toContain("too-short");
  }, 30_000);

  it("checks the requested container format", async () => {
    const file = writeWav("format.wav", 2, 0.3);
    const check = validateSegment(await inspectAudio(file), {
      textChars: 30,
      format: { codec: "mp3", sampleRate: 48_000, channels: 1 },
    });
    expect(check.ok).toBe(false);
    const codes = check.issues.map((issue) => issue.code);
    expect(codes).toContain("codec");
    expect(codes).toContain("sample-rate");
  }, 30_000);

  it("warns about long edge silence without rejecting otherwise good audio", () => {
    const check = validateSegment(
      { durationSec: 3, meanVolumeDb: -20, maxVolumeDb: -3, leadingSilenceSec: 2, trailingSilenceSec: 0.1 },
      { textChars: 10 },
    );
    expect(check.ok).toBe(true);
    expect(check.warnings.map((warning) => warning.code)).toContain("edge-silence");
  });

  it("flags a merged clip whose duration does not match its segments", () => {
    const check = validateMergedAudio(
      { durationSec: 5, meanVolumeDb: -20, maxVolumeDb: -3 },
      20,
    );
    expect(check.ok).toBe(false);
    expect(check.issues.map((issue) => issue.code)).toContain("duration-mismatch");
  });
});
