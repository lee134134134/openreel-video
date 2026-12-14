import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { ChatTtsAdapter, chatTtsVoices } from "./chattts.adapter";
import { builtinTtsContext } from "./adapter-context";

/** Minimal valid PCM WAV: a 440 Hz tone. */
function toneWav(seconds = 1, rate = 24_000): Buffer {
  const samples = Math.floor(seconds * rate);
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
    buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.3 * 32767), 44 + i * 2);
  }
  return buffer;
}

let server: http.Server;
let bodies: Array<Record<string, unknown>> = [];
let workDir = "";
const savedUrl = process.env.CHATTTS_URL;
const savedVoices = process.env.CHATTTS_VOICES;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(toneWav());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  process.env.CHATTTS_URL = `http://127.0.0.1:${address.port}`;
  process.env.CHATTTS_VOICES = "男声1=4444,女声1=2222";
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (savedUrl === undefined) delete process.env.CHATTTS_URL;
  else process.env.CHATTTS_URL = savedUrl;
  if (savedVoices === undefined) delete process.env.CHATTTS_VOICES;
  else process.env.CHATTTS_VOICES = savedVoices;
});

afterEach(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
  bodies = [];
});

describe("ChatTtsAdapter", () => {
  it("lists seed presets with audition URLs", async () => {
    expect(chatTtsVoices()).toEqual([
      { id: "男声1", seed: 4444 },
      { id: "女声1", seed: 2222 },
    ]);
    const voices = await new ChatTtsAdapter().voices(builtinTtsContext);
    expect(voices.map((voice) => voice.id)).toEqual(["男声1", "女声1"]);
    expect(voices[0].previewUrl).toBe(`/api/tts/preview/${encodeURIComponent("男声1")}`);
  });

  it("posts the voice and seed-backed text to the service and stores a wav", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "chattts-adapter-"));
    const result = await new ChatTtsAdapter().synthesize(
      "你好。",
      { voiceId: "女声1", speed: 0.9 },
      { dir: workDir, basename: "clip" },
      builtinTtsContext,
    );
    expect(bodies).toEqual([{ text: "你好。", voiceId: "女声1", speed: 0.9 }]);
    expect(result.audioPath).toMatch(/\.wav$/);
    expect(fs.existsSync(result.audioPath)).toBe(true);
    expect(result.durationSec).toBeGreaterThan(0.5);
    expect(result.voiceId).toBe("女声1");
  }, 30_000);

  it("converts to mp3 when the caller asks for it", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "chattts-adapter-"));
    const result = await new ChatTtsAdapter().synthesize(
      "你好。",
      { voiceId: "男声1", format: "mp3" },
      { dir: workDir, basename: "clip" },
      builtinTtsContext,
    );
    expect(result.audioPath).toMatch(/\.mp3$/);
    expect(fs.existsSync(result.audioPath)).toBe(true);
    expect(result.durationSec).toBeGreaterThan(0.5);
  }, 30_000);

  it("surfaces a service error instead of writing an empty clip", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "chattts-adapter-"));
    process.env.CHATTTS_URL = "http://127.0.0.1:1";
    await expect(
      new ChatTtsAdapter().synthesize(
        "你好。",
        { voiceId: "女声1" },
        { dir: workDir, basename: "clip" },
        builtinTtsContext,
      ),
    ).rejects.toThrow(/ChatTTS 服务不可用/);
  }, 30_000);
});
