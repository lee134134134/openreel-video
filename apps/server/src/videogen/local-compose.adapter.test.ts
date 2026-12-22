import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import type { VideogenPlan } from "@openreel/plugin-sdk";
import { LocalComposeAdapter } from "./local-compose.adapter";
import { MockTtsAdapter } from "../tts/mock-tts.adapter";
import { TtsRegistry, VideogenRegistry } from "../registry/registry.module";
import { SettingsService } from "../config/settings.module";
import { probeAudioDuration } from "../render/ffmpeg.utils";
import { OpencodeClient } from "../llm/opencode.client";

const ffmpegReady = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const temporary: string[] = [];
afterEach(() => { while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true }); });
if (process.env.OPENREEL_TEST_FULL !== "1") console.info("Skipping full videogen e2e; set OPENREEL_TEST_FULL=1 to enable it.");

describe("local compose adapter", () => {
  it.skipIf(!ffmpegReady)("creates real PNG and WAV artifacts offline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-scene-test-"));
    temporary.push(dir);
    const tts = new TtsRegistry();
    tts.register(new MockTtsAdapter());
    const adapter = new LocalComposeAdapter(tts, new SettingsService(), new OpencodeClient({ baseUrl: "http://localhost:9", apiKey: "", model: "" }));
    const clip = await adapter.generateScene({ index: 0, narration: "你好世界", durationSec: 2, visualPrompt: "lavender" }, {
      outDir: dir, width: 320, height: 180, fps: 30, voiceId: "test-voice",
    });
    expect(fs.readFileSync(clip.mediaPath).subarray(1, 4).toString()).toBe("PNG");
    expect(clip.audioPath && fs.existsSync(clip.audioPath)).toBe(true);
    expect(clip.durationSec).toBeGreaterThanOrEqual(2);
    expect(clip.subtitle).toBe("你好世界");
    expect(await probeAudioDuration(clip.audioPath!)).toBeGreaterThan(0);
  });

  it("draws the corner presenter window over slides when a presenter is configured", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-presenter-test-"));
    temporary.push(dir);
    const facePath = path.join(dir, "face.png");
    fs.writeFileSync(facePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const adapter = new LocalComposeAdapter(
      new TtsRegistry(),
      new SettingsService(),
      new OpencodeClient({ baseUrl: "http://localhost:9", apiKey: "", model: "" }),
    );
    const build = (adapter as unknown as {
      buildSlideSvg: (
        scene: { index: number; narration: string; subtitle?: string; durationSec: number; visualPrompt: string; slide?: { title: string; bullets: string[] } },
        beats: string[],
        beatIndex: number,
        width: number,
        height: number,
        sceneIndex: number,
        presenter?: { position: "left-top" | "right-top" | "left-bottom" | "right-bottom"; faceImage?: string; label?: string },
      ) => string;
    }).buildSlideSvg.bind(adapter);
    const scene = {
      index: 0,
      narration: "讲解要点",
      subtitle: "标题",
      durationSec: 4,
      visualPrompt: "bg",
      slide: { title: "标题", bullets: ["要点一", "要点二"] },
    };
    const plain = build(scene, ["要点一", "要点二"], 0, 1280, 720, 0);
    expect(plain).not.toContain("presenter-clip");
    const svg = build(scene, ["要点一", "要点二"], 0, 1280, 720, 0, {
      position: "right-bottom",
      faceImage: facePath,
      label: "小美",
    });
    expect(svg).toContain("presenter-clip-0");
    expect(svg).toContain("data:image/png;base64,");
    expect(svg).toContain("小美 · 主播");
  });

  it.skipIf(!ffmpegReady || process.env.OPENREEL_TEST_FULL !== "1")("runs two scenes through the database and render queue", async () => {
    // Vite 5 does not externalize node:sqlite. Loading this opt-in integration
    // through ts-node keeps the normal unit-test transform fully offline.
    const req = createRequire(path.join(process.cwd(), "package.json"));
    req("ts-node/register/transpile-only");
    const { DatabaseService } = req("./src/database/database.module.ts") as typeof import("../database/database.module");
    const { StorageService } = req("./src/storage/storage.service.ts") as typeof import("../storage/storage.service");
    const { RenderService } = req("./src/render/render.service.ts") as typeof import("../render/render.service");
    const { RenderQueueService } = req("./src/render/queue.service.ts") as typeof import("../render/queue.service");
    const { VideogenService } = req("./src/videogen/videogen.service.ts") as typeof import("../videogen/videogen.service");
    const { VideoEvalService } = req("./src/videogen/video-eval.service.ts") as typeof import("../videogen/video-eval.service");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-full-test-"));
    temporary.push(dir);
    const oldDir = process.env.OPENREEL_DATA_DIR;
    process.env.OPENREEL_DATA_DIR = dir;
    const settings = new SettingsService();
    const sqlite = new DatabaseService(settings);
    try {
      const storage = new StorageService(sqlite, settings);
      const render = new RenderService(sqlite, settings, storage);
      const queue = new RenderQueueService(render, settings, storage);
      await queue.onModuleInit();
      const tts = new TtsRegistry();
      tts.register(new MockTtsAdapter());
      const registry = new VideogenRegistry();
      const { OpencodeClient: E2eOpencodeClient } = req("./src/llm/opencode.client.ts") as typeof import("../llm/opencode.client");
      registry.register(new LocalComposeAdapter(tts, settings, new E2eOpencodeClient({ baseUrl: "http://localhost:9", apiKey: "", model: "" })));
      const evaluator = new VideoEvalService(settings, new E2eOpencodeClient({ baseUrl: "http://localhost:9", apiKey: "", model: "" }));
      const service = new VideogenService(sqlite, registry, storage, settings, render, tts, evaluator);
      const plan: VideogenPlan = {
        options: { title: "e2e", aspectRatio: "1:1", fps: 24, resolution: 720, ttsVoiceId: "default" },
        scenes: [0, 1].map((index) => ({ index, narration: `场景${index}`, durationSec: 2, visualPrompt: "card" })),
        estimatedDurationSec: 4,
      };
      const job = await service.create(plan);
      const result = await service.execute(job.id);
      expect(result?.state).toBe("done");
      expect(result?.videoUrl).toMatch(/^\/api\/files\/jobs\/.+\.mp4$/);
      queue.onModuleDestroy();
    } finally {
      await sqlite.onModuleDestroy();
      if (oldDir === undefined) delete process.env.OPENREEL_DATA_DIR; else process.env.OPENREEL_DATA_DIR = oldDir;
    }
  }, 120000);
});
