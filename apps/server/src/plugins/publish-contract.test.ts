import * as http from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "../database/testing";
import type { DatabaseService } from "../database/database.module";
import type { SettingsService } from "../config/settings.module";
import { PublishRegistry } from "../registry/registry.module";
import { PluginLoaderService } from "./plugin-loader.service";
import type { PluginManifest, PublishConnectorAdapter } from "@openreel/plugin-sdk";

const PLUGIN_CJS = `
const { readFileSync } = require("node:fs");

function base(ctx) {
  return String(ctx.credentials.baseUrl || "").replace(/\\/$/, "");
}

async function postJson(ctx, url, body, token) {
  return ctx.http.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
}

const adapter = {
  id: "publish-contract",
  label: "Contract Fake",
  platform: "contract",
  auth: "oauth2",
  async validateCredentials(creds) {
    const resp = await ctxRef.http.fetch(base(ctxRef) + "/validate", {
      headers: { Authorization: "Bearer " + String((creds && creds.apiKey) || ctxRef.credentials.apiKey || "") },
    });
    if (!resp.ok) return { ok: false, message: "invalid token" };
    const body = await resp.json();
    return { ok: true, account: body.user };
  },
  async publish(request) {
    const tokenResp = await postJson(ctxRef, base(ctxRef) + "/oauth/token", {
      clientId: ctxRef.credentials.clientId,
      clientSecret: ctxRef.credentials.clientSecret,
    });
    if (!tokenResp.ok) throw new Error("oauth failed: HTTP " + tokenResp.status);
    const { access_token: accessToken } = await tokenResp.json();
    const data = readFileSync(request.videoPath).toString("base64");
    let lastError = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const uploadResp = await postJson(ctxRef, base(ctxRef) + "/upload", { title: request.title, data }, accessToken);
      if (!uploadResp.ok) {
        lastError = "upload HTTP " + uploadResp.status;
        continue;
      }
      const { uploadId } = await uploadResp.json();
      const publishResp = await postJson(ctxRef, base(ctxRef) + "/publish", {
        uploadId,
        title: request.title,
        privacy: request.privacy,
      }, accessToken);
      if (publishResp.ok) {
        const result = await publishResp.json();
        return { platformPostId: String(result.id), url: result.url, state: "published", raw: result };
      }
      lastError = "publish HTTP " + publishResp.status;
    }
    throw new Error("publish failed after retries: " + lastError);
  },
  async status(result) {
    return { platformPostId: result.platformPostId, state: "published" };
  },
};

let ctxRef;
module.exports = {
  manifest: () => ({}),
  adapters: async (ctx) => {
    ctxRef = ctx;
    return { publish: adapter };
  },
};
`;

describe("publish connector contract (fake platform server)", () => {
  let server: http.Server;
  let baseUrl: string;
  let root: string;
  let db: DatabaseService;
  const counts = { validate: 0, token: 0, upload: 0, publish: 0 };
  let failPublish = false;

  function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  }

  function send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  beforeEach(async () => {
    counts.validate = 0;
    counts.token = 0;
    counts.upload = 0;
    counts.publish = 0;
    failPublish = false;
    db = createTestDatabase();
    server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      const body = await readBody(req);
      if (url === "/validate") {
        counts.validate += 1;
        if (req.headers.authorization !== "Bearer fake-key") return send(res, 401, { error: "bad key" });
        return send(res, 200, { user: "fake-account" });
      }
      if (url === "/oauth/token") {
        counts.token += 1;
        const payload = JSON.parse(body || "{}");
        if (payload.clientId !== "cid" || payload.clientSecret !== "csecret") {
          return send(res, 400, { error: "invalid_client" });
        }
        return send(res, 200, { access_token: "access-1", expires_in: 3600 });
      }
      if (url === "/upload") {
        counts.upload += 1;
        if (req.headers.authorization !== "Bearer access-1") return send(res, 401, { error: "unauthorized" });
        if (counts.upload === 1) return send(res, 500, { error: "temporary upload failure" });
        const payload = JSON.parse(body || "{}");
        if (!payload.title || !payload.data) return send(res, 400, { error: "missing fields" });
        return send(res, 200, { uploadId: "up-1" });
      }
      if (url === "/publish") {
        counts.publish += 1;
        if (req.headers.authorization !== "Bearer access-1") return send(res, 401, { error: "unauthorized" });
        if (failPublish) return send(res, 503, { error: "platform unavailable" });
        const payload = JSON.parse(body || "{}");
        if (payload.uploadId !== "up-1") return send(res, 400, { error: "unknown upload" });
        return send(res, 200, { id: "post-1", url: "http://127.0.0.1/post-1" });
      }
      return send(res, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;

    root = path.join(os.tmpdir(), `openreel-publish-contract-${process.pid}-${Date.now()}`);
    const dir = path.join(root, "publish-contract");
    mkdirSync(dir, { recursive: true });
    const manifest: PluginManifest = {
      id: "publish-contract",
      name: "Contract Fake",
      version: "1.0.0",
      description: "fake platform contract test",
      abi: "1.0",
      capabilities: ["publish"],
      permissions: ["net:127.0.0.1", "fs:project"],
      categories: ["publish"],
      settings: [
        { key: "baseUrl", label: "Base URL", type: "text", default: baseUrl },
        { key: "apiKey", label: "API Key", type: "password", default: "fake-key" },
        { key: "clientId", label: "Client ID", type: "text", default: "cid" },
        { key: "clientSecret", label: "Client Secret", type: "password", default: "csecret" },
      ],
    };
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(path.join(dir, "index.cjs"), PLUGIN_CJS);
    writeFileSync(path.join(dir, "sample.mp4"), Buffer.from("fake-video-bytes"));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
    await db.onModuleDestroy();
  });

  function makeLoader(): { loader: PluginLoaderService; publish: PublishRegistry } {
    const settings = { settings: { dataDir: path.join(root, "data"), pluginDir: root, port: 4107, secret: "s" } } as unknown as SettingsService;
    const publish = new PublishRegistry();
    const loader = new PluginLoaderService(
      settings,
      db,
      { register: () => undefined, remove: () => undefined } as never,
      { register: () => undefined, remove: () => undefined } as never,
      publish,
    );
    return { loader, publish };
  }

  it("loads a v2 publish connector, validates credentials, refreshes OAuth, retries an upload and publishes", async () => {
    const { loader, publish } = makeLoader();
    const result = await loader.loadAll();
    expect(result.failed).toEqual([]);
    const adapter = publish.get("publish-contract") as PublishConnectorAdapter;
    expect(adapter).toBeTruthy();

    const validate = await adapter.validateCredentials({ apiKey: "fake-key" } as never);
    expect(validate).toMatchObject({ ok: true, account: "fake-account" });

    const published = await adapter.publish({
      videoPath: path.join(root, "publish-contract", "sample.mp4"),
      title: "Contract video",
      description: "description",
      privacy: "private",
      startTimeISO: new Date().toISOString(),
    }, {} as never);
    expect(published).toMatchObject({
      platformPostId: "post-1",
      state: "published",
      url: "http://127.0.0.1/post-1",
    });
    expect(counts).toMatchObject({ validate: 1, token: 1, upload: 2, publish: 1 });
  });

  it("retries failed publishes and surfaces an actionable error after exhausting attempts", async () => {
    failPublish = true;
    const { loader, publish } = makeLoader();
    await loader.loadAll();
    const adapter = publish.get("publish-contract") as PublishConnectorAdapter;
    await expect(
      adapter.publish({
        videoPath: path.join(root, "publish-contract", "sample.mp4"),
        title: "Contract video",
        description: "description",
        privacy: "private",
        startTimeISO: new Date().toISOString(),
      }, {} as never),
    ).rejects.toThrow(/publish failed after retries: publish HTTP 503/);
    expect(counts.token).toBe(1);
    expect(counts.upload).toBe(3);
    expect(counts.publish).toBe(2);
  });
});
