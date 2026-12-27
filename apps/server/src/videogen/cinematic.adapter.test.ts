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
import type { ComfyUiService } from "./comfyui/service";
import type { FastmetalService } from "./fastmetal/service";
import type { ParallaxMotionService } from "./parallax-motion.service";

const ffmpegReady = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
const temporary: string[] = [];

beforeEach(() => {
  delete process.env.IMAGE_BASE_URL;
  delete process.env.IMAGE_API_KEY;
  delete process.env.IMAGE_MODEL;
  delete process.env.IMAGE_PAYLOAD_STYLE;
  delete process.env.VIDEOGEN_ROUTE;
});
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
  delete process.env.IMAGE_BASE_URL;
  delete process.env.IMAGE_API_KEY;
  delete process.env.IMAGE_MODEL;
  delete process.env.IMAGE_PAYLOAD_STYLE;
  delete process.env.VIDEOGEN_ROUTE;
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

function jpegFixture(dir: string): string {
  const file = path.join(dir, "still.jpg");
  const result = spawnSync(
    process.env.FFMPEG_PATH || "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x334455:s=160x90", "-frames:v", "1", file],
    { stdio: "ignore" },
  );
  if (result.status !== 0) throw new Error("could not create JPEG fixture");
  return file;
}

function mp4Fixture(dir: string): string {
  const file = path.join(dir, "fixture.mp4");
  const result = spawnSync(
    process.env.FFMPEG_PATH || "ffmpeg",
    [
      "-y", "-f", "lavfi", "-i", "color=c=0x334455:s=160x90:r=24:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file,
    ],
    { stdio: "ignore" },
  );
  if (result.status !== 0) throw new Error("could not create MP4 fixture");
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

  it.skipIf(!ffmpegReady)("normalizes JPEG provider bytes into a real PNG", async () => {
    const dir = tempDir();
    const jpeg = jpegFixture(dir);
    const b64 = fs.readFileSync(jpeg).toString("base64");
    const server = await withImageServer(jpeg, () => ({ data: [{ b64_json: b64 }] }));
    try {
      const output = path.join(dir, "out.png");
      await generateImage(
        { baseUrl: server.baseUrl, apiKey: "test", model: "test-image", style: "openai", pollTimeoutMs: 10_000, pollIntervalMs: 100 },
        { prompt: "a film still", width: 1280, height: 720, output },
      );
      expect(fs.readFileSync(output).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    } finally {
      await server.close();
    }
  });
});

describe("cinematic adapter", () => {
  it.skipIf(!ffmpegReady)("falls back to a local still when no image provider is configured (one-sentence 5s video still works)", async () => {
    const dir = tempDir();
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService());
    const clip = await adapter.generateScene({ index: 0, narration: "橘猫生气了", durationSec: 2, visualPrompt: "一只橘猫生气" }, {
      outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test",
    });
    expect(clip.kind).toBe("video");
    expect(fs.existsSync(clip.mediaPath)).toBe(true);
    expect(fs.existsSync(clip.audioPath!)).toBe(true);
    expect(clip.kind_meta?.imageEngine).toBe("local-fallback");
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

  it.skipIf(!ffmpegReady)("renders the frame-sequence path from JPEG provider stills", async () => {
    const dir = tempDir();
    const jpeg = jpegFixture(dir);
    const b64 = fs.readFileSync(jpeg).toString("base64");
    const server = await withImageServer(jpeg, () => ({ data: [{ b64_json: b64 }] }));
    process.env.IMAGE_BASE_URL = server.baseUrl;
    process.env.IMAGE_API_KEY = "test";
    delete process.env.VIDEO_BASE_URL;
    try {
      const tts = new TtsRegistry();
      tts.register(new MockTtsAdapter());
      const adapter = new CinematicAdapter(tts, new SettingsService());
      const clip = await adapter.generateScene(
        { index: 0, narration: "窗台上的猫", durationSec: 1.2, visualPrompt: "阳光下的窗台", motion: "zoom-in" },
        { outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test" },
      );
      const still = path.join(dir, "scene-0-still.png");
      expect(fs.readFileSync(still).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(clip.kind_meta?.engine).toBe("frame-sequence");
      const stream = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=index", "-of", "csv=p=0", clip.mediaPath], { encoding: "utf8" });
      expect(stream.stdout.trim()).not.toBe("");
    } finally {
      await server.close();
    }
  });

  it.skipIf(!ffmpegReady)("legacy route skips ComfyUI video diffusion and keeps local motion", async () => {
    const dir = tempDir();
    const png = pngFixture(dir);
    process.env.VIDEOGEN_ROUTE = "legacy";
    const calls = { generateImage: 0, generateVideo: 0 };
    const comfy = {
      isEnabled: () => true,
      generateImage: async (input: { output: string }) => {
        calls.generateImage += 1;
        fs.copyFileSync(png, input.output);
        return { path: input.output, engine: "comfyui" as const };
      },
      generateVideo: async () => {
        calls.generateVideo += 1;
        throw new Error("legacy route must not call ComfyUI video");
      },
    } as unknown as ComfyUiService;
    const parallax = {
      available: async () => false,
      animate: async () => undefined,
    } as unknown as ParallaxMotionService;
    const fastmetal = {
      isEnabled: () => true,
      generateVideo: async () => {
        throw new Error("legacy route must not call FastMetal");
      },
    } as unknown as FastmetalService;
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService(), comfy, parallax, fastmetal);
    const clip = await adapter.generateScene(
      { index: 0, narration: "雨夜的街道", durationSec: 1.2, visualPrompt: "雨夜的街道", motion: "zoom-in" },
      { outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test" },
    );
    expect(calls.generateImage).toBeGreaterThanOrEqual(1);
    expect(calls.generateVideo).toBe(0);
    expect(clip.kind_meta?.engine).toBe("frame-sequence");
    expect(clip.kind_meta?.deviceRoute).toBe("legacy");
    const warnings = Array.isArray(clip.kind_meta?.warnings) ? clip.kind_meta?.warnings as string[] : [];
    expect(warnings.some((w) => w.includes("跳过本地 ComfyUI 视频扩散"))).toBe(true);
  });

  it.skipIf(!ffmpegReady)("fastmetal route uses FastMetal T2V and tags the engine", async () => {
    const dir = tempDir();
    const mp4 = mp4Fixture(dir);
    process.env.VIDEOGEN_ROUTE = "fastmetal";
    const calls: string[] = [];
    const comfy = {
      isEnabled: () => false,
    } as unknown as ComfyUiService;
    const parallax = {
      available: async () => false,
      animate: async () => undefined,
    } as unknown as ParallaxMotionService;
    const fastmetal = {
      isEnabled: () => true,
      generateVideo: async (input: { prompt: string; output: string }) => {
        calls.push(input.prompt);
        fs.copyFileSync(mp4, input.output);
        return { path: input.output, engine: "fastmetal-t2v" as const };
      },
    } as unknown as FastmetalService;
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService(), comfy, parallax, fastmetal);
    const clip = await adapter.generateScene(
      {
        index: 0,
        narration: "橘猫在窗台",
        durationSec: 1.2,
        visualPrompt: "橘猫在窗台",
        promptPack: { image: "橘猫在窗台", negative: "静态", video: "橘猫跳下窗台，镜头跟随" },
      },
      { outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test" },
    );
    expect(calls).toEqual(["橘猫跳下窗台，镜头跟随"]);
    expect(clip.kind_meta?.engine).toBe("fastmetal-t2v");
    expect(clip.kind_meta?.deviceRoute).toBe("fastmetal");
    expect(clip.kind_meta?.imageEngine).toBe("local-fallback");
  });

  it.skipIf(!ffmpegReady)("fastmetal route falls back to ComfyUI video when FastMetal fails", async () => {
    const dir = tempDir();
    const png = pngFixture(dir);
    const mp4 = mp4Fixture(dir);
    process.env.VIDEOGEN_ROUTE = "fastmetal";
    const comfy = {
      isEnabled: () => true,
      generateImage: async (input: { output: string }) => {
        fs.copyFileSync(png, input.output);
        return { path: input.output, engine: "comfyui" as const };
      },
      generateVideo: async (input: { output: string }) => {
        fs.copyFileSync(mp4, input.output);
        return { path: input.output, engine: "comfyui-i2v" as const };
      },
    } as unknown as ComfyUiService;
    const parallax = {
      available: async () => false,
      animate: async () => undefined,
    } as unknown as ParallaxMotionService;
    const fastmetal = {
      isEnabled: () => true,
      generateVideo: async () => {
        throw new Error("FastMetal 不可达");
      },
    } as unknown as FastmetalService;
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService(), comfy, parallax, fastmetal);
    const clip = await adapter.generateScene(
      { index: 0, narration: "雨夜的街道", durationSec: 1.2, visualPrompt: "雨夜的街道", motion: "dynamic" },
      { outDir: dir, width: 320, height: 180, fps: 24, voiceId: "test" },
    );
    expect(clip.kind_meta?.engine).toBe("comfyui-i2v");
    const warnings = Array.isArray(clip.kind_meta?.warnings) ? clip.kind_meta?.warnings as string[] : [];
    expect(warnings.some((w) => w.includes("FastMetal T2V 失败"))).toBe(true);
  });
});

describe("cinematic reference keyframe routing (P0-1)", () => {
  it("treats character/style referenceRole as reference image (not verbatim keyframe)", () => {
    const dir = tempDir();
    const face = pngFixture(dir);
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new CinematicAdapter(tts, new SettingsService());
    const find = (adapter as any).findUserKeyframe.bind(adapter) as (scene: any) => string | undefined;

    expect(
      find({
        index: 0,
        narration: "n",
        durationSec: 2,
        visualPrompt: "v",
        shotSpec: { referenceImage: face, referenceRole: "character" },
      }),
    ).toBeUndefined();

    expect(
      find({
        index: 0,
        narration: "n",
        durationSec: 2,
        visualPrompt: "v",
        shotSpec: { referenceImage: face, referenceRole: "style" },
      }),
    ).toBeUndefined();

    // explicit keyframe (no referenceRole) is still used verbatim
    expect(
      find({
        index: 0,
        narration: "n",
        durationSec: 2,
        visualPrompt: "v",
        referenceImage: face,
      }),
    ).toBe(face);
  });
});
