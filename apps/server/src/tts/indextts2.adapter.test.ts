import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { IndexTts2Adapter } from "./indextts2.adapter";
import { builtinTtsContext } from "./adapter-context";

/** Minimal valid PCM WAV: silence the adapter can ffmpeg-convert. */
function silentWav(seconds = 0.15, rate = 16_000): Buffer {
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
  return buffer;
}

let server: http.Server;
let requests = 0;
let workDir = "";
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["INDEXTTS2_URL", "INDEXTTS2_CHUNK_CHARS", "INDEXTTS2_RETRY", "INDEXTTS2_CACHE"];

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(silentWav());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  process.env.INDEXTTS2_URL = `http://127.0.0.1:${address.port}`;
  process.env.INDEXTTS2_CHUNK_CHARS = "80";
  process.env.INDEXTTS2_RETRY = "0";
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterEach(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = "";
  requests = 0;
});

describe("IndexTts2Adapter", () => {
  it("splits long text, concatenates chunks and reuses the chunk cache", async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-adapter-"));
    const adapter = new IndexTts2Adapter();
    const text = Array.from(
      { length: 8 },
      (_, index) => `第${index}句用于测试分段合成，包含足够多的字符来触发切分。`,
    ).join("");

    const first = await adapter.synthesize(
      text,
      { voiceId: "default" },
      { dir: workDir, basename: "first" },
      builtinTtsContext,
    );
    expect(fs.existsSync(first.audioPath)).toBe(true);
    expect(first.durationSec).toBeGreaterThan(0);
    const firstRequests = requests;
    expect(firstRequests).toBeGreaterThan(1);

    const second = await adapter.synthesize(
      text,
      { voiceId: "default" },
      { dir: workDir, basename: "second" },
      builtinTtsContext,
    );
    expect(fs.existsSync(second.audioPath)).toBe(true);
    // Every chunk was already synthesized: no new model requests.
    expect(requests).toBe(firstRequests);
  }, 60_000);
});
