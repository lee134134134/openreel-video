import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { ComfyUiService } from "./service";

const ffmpegReady = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const WORKFLOW = JSON.stringify({
  "1": { class_type: "SaveImage", inputs: { filename_prefix: "__PREFIX__", images: [] } },
});

const VIDEO_WORKFLOW = JSON.stringify({
  "1": { class_type: "SaveWEBM", inputs: { filename_prefix: "__PREFIX__", blocks: ["2", 0], fps: "__FPS__" } },
});

interface FakeState {
  viewBody: Buffer;
  viewType: string;
  outputFile: string;
  outputKind: "images" | "gifs";
  uploads: number;
  promptBody?: string;
  checkpoints: string[];
}

function startFake(state: FakeState): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/system_stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (url.pathname === "/object_info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        SaveImage: {
          input: { required: { filename_prefix: ["STRING", {}], images: ["IMAGE"] } },
        },
        SaveWEBM: {
          input: { required: { filename_prefix: ["STRING", {}], blocks: ["LATENT"], fps: ["FLOAT", {}] } },
        },
        LoadImage: {
          input: { required: { image: ["STRING", {}] } },
        },
        LoadAudio: {
          input: { required: { audio: ["STRING", {}] } },
        },
        CheckpointLoaderSimple: {
          input: { required: { ckpt_name: [state.checkpoints, { tooltip: "checkpoint" }] } },
        },
      }));
      return;
    }
    if (url.pathname === "/upload/image") {
      req.on("data", () => undefined);
      req.on("end", () => {
        state.uploads += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: `upload-${state.uploads}.png` }));
      });
      return;
    }
    if (url.pathname === "/prompt") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        state.promptBody = Buffer.concat(chunks).toString("utf-8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "pid-1" }));
      });
      return;
    }
    if (url.pathname.startsWith("/history/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        "pid-1": {
          status: { status_str: "success", completed: true },
          outputs: {
            "1": { [state.outputKind]: [{ filename: state.outputFile, type: "output" }] },
          },
        },
      }));
      return;
    }
    if (url.pathname === "/view") {
      res.writeHead(200, { "Content-Type": state.viewType });
      res.end(state.viewBody);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      });
    });
  });
}

describe("ComfyUiService", () => {
  let server: http.Server;
  let tmp: string;
  let state: FakeState;
  const original = { ...process.env };

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-svc-"));
    fs.writeFileSync(path.join(tmp, "t2i.json"), WORKFLOW);
    fs.writeFileSync(path.join(tmp, "t2i-ckpt.json"), JSON.stringify({
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sd_xl_base_1.0.safetensors" } },
      "2": { class_type: "SaveImage", inputs: { filename_prefix: "__PREFIX__", images: ["1", 0] } },
    }));
    fs.writeFileSync(path.join(tmp, "i2v.json"), VIDEO_WORKFLOW);
    fs.writeFileSync(path.join(tmp, "flf2v.json"), JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "__FIRST_FRAME__" } },
      "2": { class_type: "LoadImage", inputs: { image: "__LAST_FRAME__" } },
      "3": { class_type: "SaveWEBM", inputs: { filename_prefix: "__PREFIX__", images: ["1", 0], fps: "__FPS__" } },
    }));
    state = { viewBody: PNG, viewType: "image/png", outputFile: "still.png", outputKind: "images", uploads: 0, checkpoints: ["v1-5-pruned-emaonly.safetensors"] };
    const fake = await startFake(state);
    server = fake.server;
    process.env.COMFYUI_BASE_URL = fake.url;
    process.env.COMFYUI_WORKFLOW_DIR = tmp;
    process.env.COMFYUI_T2I_WORKFLOW = "t2i.json";
    delete process.env.COMFYUI_ENABLED;
    delete process.env.VIDEOGEN_PROVIDER;
    delete process.env.COMFYUI_I2V_WORKFLOW;
    delete process.env.COMFYUI_FLF2V_WORKFLOW;
    delete process.env.COMFYUI_LIPSYNC_WORKFLOW;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it("is enabled and available when ComfyUI is configured", async () => {
    const service = new ComfyUiService();
    expect(service.isEnabled()).toBe(true);
    expect(await service.isAvailable()).toBe(true);
  });

  it("generates a PNG still locally through the fake server", async () => {
    const service = new ComfyUiService();
    const output = path.join(tmp, "out", "still.png");
    const result = await service.generateImage({
      prompt: "a lone lighthouse",
      negativePrompt: "cartoon",
      width: 768,
      height: 1344,
      seed: 1,
      output,
    });
    expect(result.engine).toBe("comfyui");
    expect(result.path).toBe(output);
    expect(fs.statSync(output).size).toBe(PNG.length);
  });

  it("substitutes an unavailable checkpoint with the one ComfyUI has installed", async () => {
    process.env.COMFYUI_T2I_WORKFLOW = "t2i-ckpt.json";
    const service = new ComfyUiService();
    const result = await service.generateImage({
      prompt: "an orange tabby cat",
      width: 512,
      height: 512,
      output: path.join(tmp, "out", "still.png"),
    });
    expect(result.warnings?.[0]).toMatch(/sd_xl_base_1\.0\.safetensors.*v1-5-pruned-emaonly\.safetensors/);
    const sent = JSON.parse(state.promptBody ?? "{}");
    expect(sent.prompt["1"].inputs.ckpt_name).toBe("v1-5-pruned-emaonly.safetensors");
  });

  it("guides the still with a reference image through core img2img when IPAdapter is absent", async () => {
    fs.writeFileSync(path.join(tmp, "t2i-img2img.json"), JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "__REF_IMAGE_1__" } },
      "2": { class_type: "SaveImage", inputs: { filename_prefix: "__PREFIX__", images: ["1", 0] } },
    }));
    const reference = path.join(tmp, "reference.png");
    fs.writeFileSync(reference, PNG);
    const service = new ComfyUiService();
    const output = path.join(tmp, "out", "still.png");
    const result = await service.generateImage({
      prompt: "same street, new angle",
      width: 512,
      height: 512,
      output,
      referenceImages: [reference],
    });
    expect(result.path).toBe(output);
    expect(state.uploads).toBe(1);
    const sent = JSON.parse(state.promptBody ?? "{}");
    expect(sent.prompt["1"].inputs.image).toBe("upload-1.png");
  });

  it("fails clearly when ComfyUI has no checkpoint installed", async () => {
    state.checkpoints = [];
    process.env.COMFYUI_T2I_WORKFLOW = "t2i-ckpt.json";
    const service = new ComfyUiService();
    await expect(service.generateImage({
      prompt: "an orange tabby cat",
      width: 512,
      height: 512,
      output: path.join(tmp, "out", "still.png"),
    })).rejects.toThrow(/缺少模型.*models\/checkpoints.*COMFYUI_CHECKPOINT/);
  });

  it("fails clearly when no I2V workflow is available", async () => {
    process.env.COMFYUI_I2V_WORKFLOW = "does-not-exist.json";
    process.env.COMFYUI_FLF2V_WORKFLOW = "nope.json";
    const service = new ComfyUiService();
    const firstFrame = path.join(tmp, "first.png");
    fs.writeFileSync(firstFrame, PNG);
    await expect(service.generateVideo({
      prompt: "slow push in",
      firstFrame,
      width: 768,
      height: 1344,
      fps: 24,
      durationSec: 4,
      output: path.join(tmp, "out", "clip.mp4"),
    })).rejects.toThrow(/I2V 工作流/);
  });

  it.skipIf(!ffmpegReady)("uses FLF2V, uploads both frames and transcodes to MP4", async () => {
    const webm = path.join(tmp, "fake.webm");
    const made = spawnSync(
      process.env.FFMPEG_PATH || "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "color=c=0x223344:s=160x90:d=0.5:r=12", "-c:v", "libvpx-vp9", "-b:v", "200k", webm],
      { stdio: "ignore" },
    );
    expect(made.status, "ffmpeg should create the fake webm fixture").toBe(0);
    state.viewBody = fs.readFileSync(webm);
    state.viewType = "video/webm";
    state.outputFile = "shot.webm";
    state.outputKind = "gifs";
    process.env.COMFYUI_I2V_WORKFLOW = "i2v.json";
    process.env.COMFYUI_FLF2V_WORKFLOW = "flf2v.json";

    const service = new ComfyUiService();
    const first = path.join(tmp, "first.png");
    const last = path.join(tmp, "last.png");
    fs.writeFileSync(first, PNG);
    fs.writeFileSync(last, PNG);
    const output = path.join(tmp, "out", "shot.mp4");
    const result = await service.generateVideo({
      prompt: "slow push in",
      firstFrame: first,
      lastFrame: last,
      width: 160,
      height: 90,
      fps: 12,
      durationSec: 0.5,
      output,
    });
    expect(result.engine).toBe("comfyui-flf2v");
    expect(result.path).toBe(output);
    expect(fs.existsSync(output)).toBe(true);
    expect(state.uploads).toBe(2);
    const probe = spawnSync(
      process.env.FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", output],
      { encoding: "utf8" },
    );
    expect(probe.stdout).toContain("h264");
  });

  it.skipIf(!ffmpegReady)("drives a talking head from narration audio and muxes the voice back", async () => {
    const webm = path.join(tmp, "face.webm");
    const madeVideo = spawnSync(
      process.env.FFMPEG_PATH || "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "color=c=0x223344:s=160x90:d=1:r=12", "-c:v", "libvpx-vp9", "-b:v", "200k", webm],
      { stdio: "ignore" },
    );
    expect(madeVideo.status, "ffmpeg should create the fake webm fixture").toBe(0);
    const wav = path.join(tmp, "voice.wav");
    const madeAudio = spawnSync(
      process.env.FFMPEG_PATH || "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", wav],
      { stdio: "ignore" },
    );
    expect(madeAudio.status, "ffmpeg should create the fake wav fixture").toBe(0);

    state.viewBody = fs.readFileSync(webm);
    state.viewType = "video/webm";
    state.outputFile = "talking.webm";
    state.outputKind = "gifs";
    const workflow = path.join(tmp, "lipsync.json");
    fs.writeFileSync(workflow, JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "__IMAGE__" } },
      "2": { class_type: "LoadAudio", inputs: { audio: "__AUDIO__" } },
      "3": { class_type: "SaveWEBM", inputs: { filename_prefix: "__PREFIX__", blocks: ["1", 0], fps: "__FPS__" } },
    }));
    process.env.COMFYUI_LIPSYNC_WORKFLOW = workflow;

    const image = path.join(tmp, "face.png");
    fs.writeFileSync(image, PNG);
    const output = path.join(tmp, "out", "talking.mp4");
    const result = await new ComfyUiService().generateLipSync({ image, audio: wav, output, fps: 12 });

    expect(result.engine).toBe("comfyui-lipsync");
    expect(result.path).toBe(output);
    expect(fs.existsSync(output)).toBe(true);
    expect(state.uploads).toBe(2);
    const sent = JSON.parse(state.promptBody ?? "{}");
    expect(sent.prompt["1"].inputs.image).toBe("upload-1.png");
    expect(sent.prompt["2"].inputs.audio).toBe("upload-2.png");
    const probe = spawnSync(
      process.env.FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", output],
      { encoding: "utf8" },
    );
    // Both picture and the narration track survive the mux.
    expect(probe.stdout).toContain("video");
    expect(probe.stdout).toContain("audio");
  });

  it("fails clearly when no lip-sync workflow is configured", async () => {
    delete process.env.COMFYUI_LIPSYNC_WORKFLOW;
    const image = path.join(tmp, "face.png");
    const audio = path.join(tmp, "voice.wav");
    fs.writeFileSync(image, PNG);
    fs.writeFileSync(audio, Buffer.from("not-really-audio"));
    await expect(new ComfyUiService().generateLipSync({
      image,
      audio,
      output: path.join(tmp, "out", "talking.mp4"),
    })).rejects.toThrow(/口型驱动工作流/);
  });

  it("refuses the placeholder lip-sync template before uploading anything", async () => {
    const workflow = path.join(tmp, "lipsync.json");
    fs.writeFileSync(workflow, JSON.stringify({
      "1": { class_type: "TODO_MuseTalk_Or_LipSync_Node", inputs: { image: "__IMAGE__", audio: "__AUDIO__" } },
    }));
    process.env.COMFYUI_LIPSYNC_WORKFLOW = workflow;
    const service = new ComfyUiService();
    expect(service.lipSyncStatus()).toMatchObject({ ready: false, placeholder: true });
    expect(service.lipSyncStatus().reason).toContain("占位模板");
    const image = path.join(tmp, "face.png");
    const audio = path.join(tmp, "voice.wav");
    fs.writeFileSync(image, PNG);
    fs.writeFileSync(audio, Buffer.from("not-really-audio"));
    await expect(service.generateLipSync({
      image,
      audio,
      output: path.join(tmp, "out", "talking.mp4"),
    })).rejects.toThrow(/占位模板/);
    expect(state.uploads).toBe(0);
  });
});
