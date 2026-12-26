import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ComfyUiClient, promptErrorText, readComfyUiConfig, type ComfyUiConfig } from "./client";

// 1x1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

interface FakeState {
  promptBody?: string;
  uploadBody?: string;
  viewed?: string;
  entry: Record<string, unknown>;
  objectInfoHits: number;
}

function startFake(state: FakeState): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/system_stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ system: { comfyui_version: "fake" } }));
      return;
    }
    if (url.pathname === "/object_info") {
      state.objectInfoHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        CheckpointLoaderSimple: {
          input: { required: { ckpt_name: [["v1-5-pruned-emaonly.safetensors"], {}] } },
        },
      }));
      return;
    }
    if (url.pathname === "/upload/image") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        state.uploadBody = Buffer.concat(chunks).toString("latin1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "anchor.png", subfolder: "openreel" }));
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
      res.end(JSON.stringify(state.entry));
      return;
    }
    if (url.pathname === "/view") {
      state.viewed = url.searchParams.get("filename") ?? "";
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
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

function makeConfig(baseUrl: string, workflowDir: string): ComfyUiConfig {
  return {
    baseUrl,
    workflowDir,
    t2iWorkflow: path.join(workflowDir, "t2i-sdxl.json"),
    timeoutMs: 10_000,
    pollIntervalMs: 100,
    steps: 8,
    cfg: 6,
  };
}

describe("readComfyUiConfig", () => {
  const original = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it("is off by default", () => {
    delete process.env.COMFYUI_BASE_URL;
    delete process.env.COMFYUI_ENABLED;
    delete process.env.VIDEOGEN_PROVIDER;
    expect(readComfyUiConfig()).toBeUndefined();
  });

  it("enables on explicit URL / flag / provider and exposes defaults", () => {
    process.env.COMFYUI_BASE_URL = "";
    process.env.COMFYUI_ENABLED = "1";
    process.env.VIDEOGEN_PROVIDER = "comfyui";
    process.env.COMFYUI_STEPS = "30";
    process.env.COMFYUI_CFG = "7.5";
    const config = readComfyUiConfig();
    expect(config).toBeDefined();
    expect(config!.baseUrl).toBe("http://127.0.0.1:8188");
    expect(config!.steps).toBe(30);
    expect(config!.cfg).toBe(7.5);
    expect(config!.t2iWorkflow).toContain("t2i-sdxl.json");
    expect(config!.i2vWorkflow).toContain("i2v-ltx.json");
    expect(config!.flf2vWorkflow).toContain("flf2v-ltx.json");
  });
});

describe("ComfyUiClient", () => {
  let server: http.Server;
  let client: ComfyUiClient;
  let state: FakeState;
  let tmp: string;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-"));
    state = {
      objectInfoHits: 0,
      entry: {
        status: { status_str: "success", completed: true },
        outputs: {
          "7": { images: [{ filename: "still.png", subfolder: "openreel", type: "output" }] },
        },
      },
    };
    const fake = await startFake(state);
    server = fake.server;
    client = new ComfyUiClient(makeConfig(fake.url, tmp));
  });

  afterEach(async () => {
    await stop(server);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("health checks without throwing", async () => {
    expect(await client.health()).toBe(true);
  });

  it("caches /object_info between calls", async () => {
    const first = await client.objectInfo();
    await client.objectInfo();
    expect(state.objectInfoHits).toBe(1);
    expect(first.CheckpointLoaderSimple).toBeDefined();
  });

  it("formats ComfyUI validation errors with node, value and allowed options", () => {
    const text = promptErrorText(JSON.stringify({
      error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
      node_errors: {
        "1": {
          class_type: "CheckpointLoaderSimple",
          errors: [{
            type: "value_not_in_list",
            message: "Value not in list",
            extra_info: {
              input_name: "ckpt_name",
              input_config: [["v1-5-pruned-emaonly.safetensors"], { tooltip: "" }],
              received_value: "sd_xl_base_1.0.safetensors",
            },
          }],
        },
      },
    }));
    expect(text).toContain("节点 1 (CheckpointLoaderSimple).ckpt_name");
    expect(text).toContain('当前值 "sd_xl_base_1.0.safetensors"');
    expect(text).toContain("可选: v1-5-pruned-emaonly.safetensors");
  });

  it("runs a workflow, downloads the output PNG and reports image kind", async () => {
    const output = path.join(tmp, "out", "scene-0-still.png");
    const result = await client.run({ "1": { class_type: "X", inputs: {} } }, output);
    expect(result.kind).toBe("image");
    expect(result.files).toHaveLength(1);
    expect(fs.existsSync(path.join(tmp, "out", "scene-0-still.png"))).toBe(true);
    expect(fs.statSync(path.join(tmp, "out", "scene-0-still.png")).size).toBe(PNG.length);
    expect(state.viewed).toBe("still.png");
    const sent = JSON.parse(state.promptBody ?? "{}");
    expect(sent.prompt).toBeDefined();
    expect(sent.client_id).toMatch(/^openreel-/);
  });

  it("uploads multipart images and returns subfolder/name", async () => {
    const image = path.join(tmp, "ref.png");
    fs.writeFileSync(image, PNG);
    expect(await client.uploadImage(image)).toBe("openreel/anchor.png");
    expect(state.uploadBody).toContain("name=\"image\"");
    expect(state.uploadBody).toContain("overwrite");
  });

  it("surfaces ComfyUI execution errors", async () => {
    state.entry = {
      status: { status_str: "error", messages: [["execution_error", "bad model"]] },
      outputs: {},
    };
    await expect(client.run({}, path.join(tmp, "err.png"))).rejects.toThrow(/bad model/);
  });
});
