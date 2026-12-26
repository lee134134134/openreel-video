#!/usr/bin/env node
/**
 * Smoke test for bin/openreel.mjs.
 *
 * Covers: help, doctor --json passthrough, documented server-unavailable
 * failure, look/render against a mock HTTP server (including local upload),
 * HTTP error output, look ok=false exit code, and local media probe.
 *
 * Run: pnpm cli:smoke  (or node scripts/cli-smoke.mjs)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO_ROOT, "bin/openreel.mjs");

function runCli(args, { timeout = 60_000, env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

/** Async variant so the in-process mock HTTP server can answer while the CLI runs. */
function runCliAsync(args, { timeout = 60_000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`CLI timed out after ${timeout}ms: ${args.join(" ")}`));
        return;
      }
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function writeTinyWav(filePath) {
  const sampleRate = 8000;
  const samples = 800;
  const dataSize = samples * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(filePath, wav);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function startMockServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const bodyBuffer = await readBody(req);
    let body = null;
    if ((req.headers["content-type"] || "").includes("application/json") && bodyBuffer.length) {
      try {
        body = JSON.parse(bodyBuffer.toString("utf8"));
      } catch {
        body = bodyBuffer.toString("utf8");
      }
    }
    requests.push({
      method: req.method,
      path: url.pathname,
      headers: req.headers,
      body,
      rawBody: bodyBuffer,
    });

    if (req.method === "GET" && url.pathname === "/api/render/jobs/job-123") {
      return sendJson(res, 200, { id: "job-123", kind: "assembly", state: "done", progress: 1 });
    }
    if (req.method === "GET" && url.pathname === "/api/render/jobs/missing") {
      return sendJson(res, 404, { statusCode: 404, error: "Not Found", message: "render job missing not found" });
    }
    if (req.method === "POST" && url.pathname === "/api/uploads") {
      return sendJson(res, 200, {
        id: "upload-1",
        kind: "video",
        filename: "sample.mp4",
        url: "/api/files/uploads/sample.mp4",
      });
    }
    if (req.method === "POST" && url.pathname === "/api/render/look") {
      if (body?.jobId === "defective") {
        return sendJson(res, 200, { ok: false, issues: [{ code: "black", severity: "error", message: "black frames detected" }] });
      }
      return sendJson(res, 200, { ok: true, echo: body });
    }
    return sendJson(res, 404, { statusCode: 404, message: "mock route not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    requests,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function getClosedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function main() {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openreel-cli-smoke-"));
  const mock = await startMockServer();
  let checks = 0;
  const ok = (condition, message) => {
    assert.ok(condition, message);
    checks += 1;
  };
  const eq = (actual, expected, message) => {
    assert.equal(actual, expected, message);
    checks += 1;
  };

  try {
    // 1. Help exposes the documented commands.
    const help = runCli(["--help"]);
    eq(help.status, 0, "help exits 0");
    for (const fragment of ["doctor", "look", "render", "media probe", "OPENREEL_SERVER_URL"]) {
      ok(help.stdout.includes(fragment), `help mentions ${fragment}`);
    }

    // 2. doctor --json forwards the script's machine-readable output.
    const doctor = runCli(["doctor", "--json"], { timeout: 120_000 });
    ok(doctor.status === 0 || doctor.status === 1, `doctor --json exits 0/1 (got ${doctor.status})`);
    let doctorReport;
    try {
      doctorReport = JSON.parse(doctor.stdout);
    } catch (error) {
      throw new Error(`doctor --json stdout is not pure JSON: ${error.message}\n${doctor.stdout.slice(0, 500)}\n${doctor.stderr}`, { cause: error });
    }
    ok(doctorReport && typeof doctorReport === "object", "doctor --json returns object");
    ok(Array.isArray(doctorReport.checks) && doctorReport.checks.length > 0, "doctor report has checks[]");
    ok(typeof doctorReport.ready === "boolean", "doctor report has ready boolean");
    ok(doctorReport.summary && typeof doctorReport.summary.pass === "number", "doctor report has summary");

    // 3. Server unavailable fails with documented hint.
    const closedPort = await getClosedPort();
    const unavailable = runCli(["render", "job-123", "--server", `http://127.0.0.1:${closedPort}`]);
    eq(unavailable.status, 1, "unavailable server exits 1");
    ok(unavailable.stderr.includes("无法连接 OpenReel 服务"), "unavailable message mentions server");
    ok(unavailable.stderr.includes("OPENREEL_SERVER_URL"), "unavailable message documents env/flag hint");
    eq(unavailable.stdout.trim(), "", "unavailable does not pollute stdout");

    // 4. render + look (job id, options, local upload, defects, HTTP error).
    const render = await runCliAsync(["render", "job-123", "--server", mock.baseUrl]);
    eq(render.status, 0, "render exits 0");
    eq(JSON.parse(render.stdout).id, "job-123", "render prints job JSON");

    const lookJob = await runCliAsync([
      "look",
      "job-123",
      "--server",
      mock.baseUrl,
      "--count",
      "4",
      "--times",
      "1,2",
      "--range",
      "0,5",
      "--no-sheet",
    ]);
    eq(lookJob.status, 0, "look job exits 0");
    const lookJobBody = JSON.parse(lookJob.stdout).echo;
    eq(lookJobBody.jobId, "job-123", "look sends jobId");
    eq(lookJobBody.count, 4, "look sends count");
    eq(JSON.stringify(lookJobBody.times), JSON.stringify([1, 2]), "look sends times");
    eq(JSON.stringify(lookJobBody.range), JSON.stringify([0, 5]), "look sends range");
    eq(lookJobBody.noSheet, true, "look sends noSheet");

    const samplePath = path.join(tmpDir, "sample.mp4");
    fs.writeFileSync(samplePath, "fake-video-bytes-for-multipart-smoke");
    const lookFile = await runCliAsync(["look", samplePath, "--server", mock.baseUrl]);
    eq(lookFile.status, 0, "look local file exits 0");
    const uploadRequest = mock.requests.find((request) => request.method === "POST" && request.path === "/api/uploads");
    ok(Boolean(uploadRequest), "local file upload request was made");
    ok(String(uploadRequest.headers["content-type"]).startsWith("multipart/form-data"), "upload uses multipart form data");
    ok(uploadRequest.rawBody.toString("utf8").includes("sample.mp4"), "upload includes original filename");
    eq(JSON.parse(lookFile.stdout).echo.videoUrl, "/api/files/uploads/sample.mp4", "look uses uploaded url");

    const lookDefective = await runCliAsync(["look", "defective", "--server", mock.baseUrl]);
    eq(lookDefective.status, 1, "look ok=false exits 1");
    eq(JSON.parse(lookDefective.stdout).ok, false, "look ok=false still prints JSON");

    const missing = await runCliAsync(["render", "missing", "--server", mock.baseUrl]);
    eq(missing.status, 1, "HTTP error exits 1");
    ok(missing.stderr.includes("HTTP 404"), "HTTP error reports status");
    ok(missing.stderr.includes("render job missing not found"), "HTTP error reports server message");

    // 5. media probe on a locally generated WAV.
    const wavPath = path.join(tmpDir, "probe.wav");
    writeTinyWav(wavPath);
    const probe = runCli(["media", "probe", wavPath]);
    eq(probe.status, 0, "media probe exits 0");
    const probeJson = JSON.parse(probe.stdout);
    ok(Array.isArray(probeJson.streams) && probeJson.streams.length > 0, "media probe returns streams");
    ok(String(probeJson.format?.format_name || "").includes("wav"), "media probe detects wav format");

    // 6. Usage error.
    const usageError = runCli(["look"]);
    eq(usageError.status, 2, "usage error exits 2");

    console.log(`CLI smoke passed: ${checks} assertions`);
  } finally {
    await mock.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`CLI smoke failed: ${error?.stack || error}`);
  process.exitCode = 1;
});
