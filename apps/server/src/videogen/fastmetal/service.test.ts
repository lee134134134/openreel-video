import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  FastmetalService,
  normalizeFastmetalSize,
  readFastmetalConfig,
} from "./service";

const FAKE_VIDEO = Buffer.from("FAKE-FASTMETAL-MP4-BYTES");

interface FakeFastmetalState {
  generateBody?: Record<string, unknown>;
  statusCalls: number;
  statusMode: "normal" | "reject" | "no-model" | "crash";
  stopCalled: number;
  videoFile?: string;
}

function startFakeFastmetal(state: FakeFastmetalState): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/generate" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        state.generateBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (state.statusMode === "reject") {
          json(200, { ok: false, msg: "已有生成任务在运行，请先停止或等待完成" });
          return;
        }
        json(200, { ok: true, msg: "/fake/output/gen_abc.mp4" });
      });
      return;
    }
    if (url.pathname === "/api/status") {
      state.statusCalls += 1;
      if (state.statusMode === "no-model") {
        json(200, { running: false, done: false, model_ready: false, out_path: null });
        return;
      }
      if (state.statusMode === "crash") {
        json(200, { running: false, done: false, model_ready: true, out_path: "/fake/output/gen_abc.mp4", log: "boom" });
        return;
      }
      const done = state.statusCalls >= 2;
      json(200, {
        running: !done,
        video_ready: done,
        done,
        out_path: "/fake/output/gen_abc.mp4",
        model_ready: true,
        params: state.generateBody,
        log: "",
      });
      return;
    }
    if (url.pathname === "/api/video") {
      state.videoFile = url.searchParams.get("f") ?? "";
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(FAKE_VIDEO);
      return;
    }
    if (url.pathname === "/api/stop" && req.method === "POST") {
      state.stopCalled += 1;
      json(200, { ok: true });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function stop(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

const original = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in original)) delete process.env[key];
  }
  Object.assign(process.env, original);
});

describe("readFastmetalConfig", () => {
  it("defaults to the local console on 8766 with fast mode on", () => {
    delete process.env.FASTMETAL_ENABLED;
    delete process.env.FASTMETAL_BASE_URL;
    delete process.env.FASTMETAL_FAST;
    const config = readFastmetalConfig();
    expect(config?.baseUrl).toBe("http://127.0.0.1:8766");
    expect(config?.fast).toBe(true);
    expect(config?.maxEdge).toBe(854);
    expect(config?.validateOutput).toBe(true);
  });

  it("can be disabled or switched to non-fast mode", () => {
    process.env.FASTMETAL_ENABLED = "0";
    expect(readFastmetalConfig()).toBeUndefined();
    process.env.FASTMETAL_ENABLED = "1";
    process.env.FASTMETAL_BASE_URL = "http://127.0.0.1:9999/";
    process.env.FASTMETAL_FAST = "false";
    const config = readFastmetalConfig();
    expect(config?.baseUrl).toBe("http://127.0.0.1:9999");
    expect(config?.fast).toBe(false);
  });
});

describe("normalizeFastmetalSize", () => {
  it("snaps to documented 32px presets with the 480p review-cut cap", () => {
    expect(normalizeFastmetalSize(854, 480)).toEqual({ width: 832, height: 480 });
    expect(normalizeFastmetalSize(1280, 720)).toEqual({ width: 832, height: 480 });
    expect(normalizeFastmetalSize(720, 1280)).toEqual({ width: 480, height: 832 });
    expect(normalizeFastmetalSize(832, 480)).toEqual({ width: 832, height: 480 });
    expect(normalizeFastmetalSize(320, 180)).toEqual({ width: 320, height: 160 });
    expect(normalizeFastmetalSize(3840, 2160, 1280)).toEqual({ width: 1280, height: 704 });
  });
});

describe("FastmetalService", () => {
  it("submits, polls and downloads a T2V clip", async () => {
    const state: FakeFastmetalState = { statusCalls: 0, statusMode: "normal", stopCalled: 0 };
    const fake = await startFakeFastmetal(state);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-fastmetal-"));
    process.env.FASTMETAL_BASE_URL = fake.url;
    process.env.FASTMETAL_POLL_INTERVAL_MS = "100";
    process.env.FASTMETAL_VALIDATE = "0";
    delete process.env.FASTMETAL_ENABLED;
    try {
      const service = new FastmetalService();
      const output = path.join(dir, "scene-0.mp4");
      const result = await service.generateVideo({
        prompt: "雨夜街道，镜头缓慢推近",
        width: 854,
        height: 480,
        seed: 7,
        output,
      });
      expect(result.engine).toBe("fastmetal-t2v");
      expect(result.path).toBe(output);
      expect(fs.readFileSync(output)).toEqual(FAKE_VIDEO);
      expect(state.generateBody).toMatchObject({
        prompt: "雨夜街道，镜头缓慢推近",
        width: 832,
        height: 480,
        seed: 7,
        fast: true,
        num_frames: 121,
      });
      expect(state.videoFile).toBe("gen_abc.mp4");
      expect(state.statusCalls).toBeGreaterThanOrEqual(2);
    } finally {
      await stop(fake.server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces console rejection and missing model", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-fastmetal-"));
    const state: FakeFastmetalState = { statusCalls: 0, statusMode: "reject", stopCalled: 0 };
    const fake = await startFakeFastmetal(state);
    process.env.FASTMETAL_BASE_URL = fake.url;
    process.env.FASTMETAL_POLL_INTERVAL_MS = "100";
    try {
      const service = new FastmetalService();
      await expect(
        service.generateVideo({ prompt: "cat", width: 832, height: 480, output: path.join(dir, "a.mp4") }),
      ).rejects.toThrow(/已有生成任务在运行/);

      state.statusMode = "no-model";
      await expect(
        service.generateVideo({ prompt: "cat", width: 832, height: 480, output: path.join(dir, "b.mp4") }),
      ).rejects.toThrow(/模型权重不完整/);
    } finally {
      await stop(fake.server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails with the log tail when the render process exits without output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-fastmetal-"));
    const state: FakeFastmetalState = { statusCalls: 0, statusMode: "crash", stopCalled: 0 };
    const fake = await startFakeFastmetal(state);
    process.env.FASTMETAL_BASE_URL = fake.url;
    process.env.FASTMETAL_POLL_INTERVAL_MS = "100";
    try {
      const service = new FastmetalService();
      await expect(
        service.generateVideo({ prompt: "cat", width: 832, height: 480, output: path.join(dir, "c.mp4") }),
      ).rejects.toThrow(/没有产出视频.*boom/);
    } finally {
      await stop(fake.server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces a failed status with exit code and validation error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "[envsitter: DATABASE_URL redacted]-fastmetal-"));
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (url.pathname === "/api/generate") {
        res.end(JSON.stringify({ ok: true, msg: "/fake/output/gen_bad.mp4" }));
        return;
      }
      if (url.pathname === "/api/status") {
        res.end(JSON.stringify({
          running: false,
          done: false,
          failed: true,
          exit_code: 1,
          error: "生成进程退出码 1",
          out_path: "/fake/output/gen_bad.mp4",
          model_ready: true,
          log: "traceback",
        }));
        return;
      }
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    process.env.FASTMETAL_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.FASTMETAL_POLL_INTERVAL_MS = "100";
    try {
      const service = new FastmetalService();
      await expect(
        service.generateVideo({ prompt: "cat", width: 854, height: 480, output: path.join(dir, "bad.mp4") }),
      ).rejects.toThrow(/FastMetal 生成失败.*退出码 1/);
      expect(fs.existsSync(path.join(dir, "bad.mp4"))).toBe(false);
    } finally {
      await stop(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
