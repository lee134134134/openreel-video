import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildCinematicPrompt,
  buildCinematicStillVideoArgs,
  CinematicAdapter,
  CINEMATIC_LAW,
} from "./cinematic.adapter";
import { generateImage, readImageGenConfig } from "./image-generation.client";
import { TtsRegistry } from "../registry/registry.module";
import { MockTtsAdapter } from "../tts/mock-tts.adapter";
import { SettingsService } from "../config/settings.module";

const ffmpegReady = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
const temporary: string[] = [];

beforeEach(() => {
  delete process.env.IMAGE_BASE_URL;
  delete process.env.IMAGE_API_KEY;
  delete process.env.IMAGE_MODEL;
  delete process.env.IMAGE_PAYLOAD_STYLE;
});
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
  delete process.env.IMAGE_BASE_URL;
  delete process.env.IMAGE_API_KEY;
  delete process.env.IMAGE_MODEL;
  delete process.env.IMAGE_PAYLOAD_STYLE;
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-cinematic-"));
  temporary.push(dir);
  return dir;
}

function pngFixture(dir: string): string {
  const file = path.join(dir, "still.png");
  const result = spawnSync(
    process.env.FFMPEG_PATH || "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x334455:s=160x90", "-frames:v", "1", file],
    { stdio: "ignore" },
  );
  if (result.status !== 0) throw new Error("could not create PNG fixture");
  return file;
}

async function withImageServer(
  png: string,
  handler: (url: string, body: Record<string, unknown>) => unknown,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw || "{}") as Record<string, unknown>; } catch { body = {}; }
      const payload = handler(String(req.url ?? ""), body);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("cinematic prompts", () => {
  it("locks the film look and keeps continuity, while forbidding slides", () => {
    const prompt = buildCinematicPrompt(
      { index: 0, narration: "清晨的街道", durationSec: 4, visualPrompt: "雨后的老城区街道，晨光斜射", motionDescription: "缓慢推近" },
      "同一台 35mm 镜头，冷青暗部",
      "屋顶远景",
    );
    expect(prompt).toContain("雨后的老城区街道");
    expect(prompt).toContain("同一台 35mm 镜头");
    expect(prompt).toContain("Match-cut");
    expect(prompt).toContain("Photorealistic cinematic film still");
    expect(prompt).toContain(CINEMATIC_LAW);
    expect(prompt.length).toBeLessThanOrEqual(3_800);
  });
});

describe("cinematic still animation", () => {
  it("builds a 24 fps film-look chain with camera movement and grain", () => {
    const args = buildCinematicStillVideoArgs({
      still: "/tmp/still.png",
      output: "/tmp/shot.mp4",
      width: 1280,
      height: 720,
      fps: 24,
      durationSec: 4,
      motion: "zoom-in",
    });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).toContain("zoompan");
    expect(graph).toContain("z='1+0.10*on/96'");
    expect(graph).toContain("noise=alls=6");
    expect(graph).toContain("vignette=PI/5");
    expect(graph).toContain("blend=all_mode=screen");
    expect(graph).toContain("eq=contrast=1.06");
    expect(args).toContain("24");
    expect(args).toContain("-crf");
    expect(args).toContain("19");
  });
});

describe("image generation client", () => {
  it("reads an OpenAI-compatible config and detects Kie by host", () => {
    process.env.IMAGE_BASE_URL = "https://api.kie.ai";
    process.env.IMAGE_API_KEY = "k";
    const kie = readImageGenConfig();
    expect(kie?.style).toBe("kie");
    expect(kie?.model).toBe("nano-banana-2");

    process.env.IMAGE_BASE_URL = "https://gateway.example.com/v1";
    process.env.IMAGE_MODEL = "seedream-4";
    const openai = readImageGenConfig();
    expect(openai?.style).toBe("openai");
    expect(openai?.model).toBe("seedream-4");
  });

  it.skipIf(!ffmpegReady)("downloads a b64 image from an images/generations endpoint", async () => {
    const dir = tempDir();
    const png = pngFixture(dir);
    const b64 = fs.readFileSync(png).toString("base64");
    const server = await withImageServer(png, (url, body) => {
      expect(url).toBe("/images/generations");
      expect(String(body.prompt)).toContain("film still");
      return { data: [{ b64_json: b64 }] };
    });
    try {
      const output = path.join(dir, "out.png");
      await generateImage(
        { baseUrl: server.baseUrl, apiKey: "test", model: "test-image", style: "openai", pollTimeoutMs: 10_000, pollIntervalMs: 100 },
        { prompt: "a film still", width: 1280, height: 720, output },
      );
      expect(fs.statSync(output).size).toBeGreaterThan(0);
      expect(fs.readFileSync(output).subarray(1, 4).toString()).toBe("PNG");
    } finally {
      await server.close();
    }
  });
});

describe("cinematic adapter", () => {
  it("refuses to render slides when no image provider is configured", async () => {
    const dir = tempDir();
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService());
    await expect(
      adapter.generateScene({ index: 0, narration: "测试", durationSec: 2, visualPrompt: "街道" }, {
        outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test",
      }),
    ).rejects.toThrow(/IMAGE_BASE_URL/);
  });

  it.skipIf(!ffmpegReady)("turns a generated still into a real 24 fps shot with narration", async () => {
    const dir = tempDir();
    const png = pngFixture(dir);
    const b64 = fs.readFileSync(png).toString("base64");
    const server = await withImageServer(png, () => ({ data: [{ b64_json: b64 }] }));
    process.env.IMAGE_BASE_URL = server.baseUrl;
    process.env.IMAGE_API_KEY = "test";
    delete process.env.VIDEO_BASE_URL;
    try {
      const tts = new TtsRegistry();
      tts.register(new MockTtsAdapter());
      const adapter = new CinematicAdapter(tts, new SettingsService());
      const clip = await adapter.generateScene(
        { index: 0, narration: "雨夜的街道", durationSec: 1.5, visualPrompt: "雨夜的街道，霓虹倒影", motion: "dynamic" },
        { outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test" },
      );
      expect(clip.kind).toBe("video");
      expect(clip.placeholder).toBe(false);
      expect(fs.existsSync(clip.mediaPath)).toBe(true);
      expect(path.extname(clip.mediaPath)).toBe(".mp4");
      expect(clip.audioPath && fs.existsSync(clip.audioPath)).toBe(true);
      const fps = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", clip.mediaPath], { encoding: "utf8" });
      expect(fps.stdout.trim()).toBe("24/1");
    } finally {
      await server.close();
    }
  });
});
