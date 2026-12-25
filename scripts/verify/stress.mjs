#!/usr/bin/env node
/**
 * Repeatable browser memory / export stress verification (V2 / M4).
 *
 * Drives the real Web app in headless Chromium: creates a project, imports a
 * generated test video, plays it in a loop, then runs N consecutive exports
 * while sampling JS heap / DOM counters via the Chrome DevTools Protocol.
 * This complements the deterministic core lifecycle unit tests with a real
 * browser long-run measurement.
 *
 * Usage:
 *   node scripts/verify/stress.mjs
 *   node scripts/verify/stress.mjs --playback-minutes=1 --exports=3 --out=/tmp/stress.json
 *   node scripts/verify/stress.mjs --smoke
 *
 * Defaults (match docs/performance-optimization-todo.md V2 acceptance):
 *   url=http://127.0.0.1:4173  playback=10min  exports=10  maxGrowth=256MB
 *
 * If the preview server is not reachable and `apps/web/dist/index.html`
 * exists, the script starts `pnpm -C apps/web preview` itself and stops it on
 * exit. Run `pnpm -C apps/web build` first after source changes.
 *
 * Exit codes: 0 pass, 1 stress/regression failure, 2 usage/prep error.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const ROOT = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArgs(argv) {
  const options = {
    url: process.env.OPENREEL_BROWSER_URL || "http://127.0.0.1:4173",
    playbackSeconds: 600,
    exports: 10,
    sampleIntervalMs: 5000,
    maxGrowthMb: 256,
    exportTimeoutMs: 180000,
    out: path.join(os.tmpdir(), "openreel-stress-report.json"),
    chromium: process.env.OPENREEL_CHROMIUM || process.env.CHROME_PATH || null,
    headed: false,
    smoke: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--smoke") {
      options.smoke = true;
      options.playbackSeconds = 12;
      options.exports = Math.min(options.exports, 2);
      options.sampleIntervalMs = Math.min(options.sampleIntervalMs, 3000);
    } else if (arg === "--headed") options.headed = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--url=")) options.url = arg.slice("--url=".length);
    else if (arg.startsWith("--playback-seconds=")) options.playbackSeconds = Number(arg.slice("--playback-seconds=".length));
    else if (arg.startsWith("--playback-minutes=")) options.playbackSeconds = Number(arg.slice("--playback-minutes=".length)) * 60;
    else if (arg.startsWith("--exports=")) options.exports = Number(arg.slice("--exports=".length));
    else if (arg.startsWith("--sample-interval-ms=")) options.sampleIntervalMs = Number(arg.slice("--sample-interval-ms=".length));
    else if (arg.startsWith("--max-growth-mb=")) options.maxGrowthMb = Number(arg.slice("--max-growth-mb=".length));
    else if (arg.startsWith("--export-timeout-ms=")) options.exportTimeoutMs = Number(arg.slice("--export-timeout-ms=".length));
    else if (arg.startsWith("--out=")) options.out = path.resolve(ROOT, arg.slice("--out=".length));
    else if (arg.startsWith("--chromium=")) options.chromium = arg.slice("--chromium=".length);
    else throw new Error(`未知参数: ${arg}`);
  }
  for (const [name, value] of [
    ["playbackSeconds", options.playbackSeconds],
    ["exports", options.exports],
    ["sampleIntervalMs", options.sampleIntervalMs],
    ["maxGrowthMb", options.maxGrowthMb],
  ]) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} 必须是非负数字`);
  }
  if (!Number.isInteger(options.exports) || options.exports < 1) {
    throw new Error("--exports 必须是正整数");
  }
  return options;
}

function printUsage() {
  console.log(`浏览器播放 / 连续导出内存压测（V2 / M4）

用法: node scripts/verify/stress.mjs [选项]

选项:
  --url <url>                   Web 地址（默认 ${process.env.OPENREEL_BROWSER_URL || "http://127.0.0.1:4173"}，不可达时自动启动 preview）
  --playback-seconds <n>        循环播放采样时长（默认 600 秒 = 10 分钟）
  --playback-minutes <n>        同上，按分钟指定
  --exports <n>                 连续导出次数（默认 10）
  --sample-interval-ms <n>      播放期间采样间隔（默认 5000ms）
  --max-growth-mb <n>           JS 堆增长上限（默认 256MB）
  --export-timeout-ms <n>       单次导出超时（默认 180000ms）
  --out <file>                  报告 JSON 输出路径（默认系统临时目录 openreel-stress-report.json）
  --chromium <path>             指定 Chromium/Chrome 可执行文件（默认自动探测本机 Chrome）
  --headed                      显示浏览器窗口（默认无头）
  --smoke                       快速冒烟（12 秒播放 + 2 次导出）
  --help                        显示帮助`);
}

function findChromium(explicit) {
  const candidates = [
    explicit,
    process.env.OPENREEL_CHROMIUM,
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveFfmpeg() {
  const candidates = [
    process.env.FFMPEG_PATH,
    "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "ffmpeg",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "ffmpeg") return candidate;
    if (fs.existsSync(candidate)) return candidate;
  }
  return "ffmpeg";
}

function generateTestVideo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-stress-"));
  const input = path.join(dir, "stress-input.mp4");
  const ffmpeg = resolveFfmpeg();
  const result = spawnSync(
    ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=640x360:r=24:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      input,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0 || !fs.existsSync(input) || fs.statSync(input).size === 0) {
    throw new Error(`生成测试视频失败 (${ffmpeg}): ${(result.stderr || "").trim().slice(-400)}`);
  }
  return { dir, input, bytes: fs.statSync(input).size };
}

async function isReachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}

async function ensurePreviewServer(url) {
  if (await isReachable(url)) return null;
  const parsed = new URL(url);
  const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  const distIndex = path.join(ROOT, "apps/web/dist/index.html");
  if (!local) throw new Error(`Web 地址不可达: ${url}`);
  if (!fs.existsSync(distIndex)) {
    throw new Error(`Web 地址不可达且缺少 ${distIndex}；请先运行 pnpm -C apps/web build`);
  }
  const port = parsed.port || "4173";
  const child = spawn("pnpm", ["-C", "apps/web", "preview", "--host", "127.0.0.1", "--port", port], {
    cwd: ROOT,
    stdio: "ignore",
    env: process.env,
  });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (await isReachable(url)) return child;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  throw new Error(`预览服务启动失败: ${url}`);
}

function stopChild(child) {
  if (!child) return;
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

async function loadPlaywright() {
  const candidates = [
    path.join(ROOT, "apps/studio/node_modules/@playwright/test"),
    "@playwright/test",
  ];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法加载 @playwright/test: ${lastError?.message ?? lastError}`);
}

function createMemorySampler(context, page, startedAt) {
  let cdp = null;
  let enabled = false;
  const init = async () => {
    cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable").catch(() => undefined);
    enabled = true;
  };
  const sample = async (tag) => {
    if (!enabled) throw new Error("CDP sampler not initialized");
    await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
    const heap = await cdp.send("Runtime.getHeapUsage").catch(() => ({ usedSize: 0, totalSize: 0, embedderHeapUsedSize: 0, backingStorageSize: 0 }));
    const perf = await cdp.send("Performance.getMetrics").catch(() => ({ metrics: [] }));
    const metric = (name) => perf.metrics.find((item) => item.name === name)?.value ?? null;
    return {
      tag,
      atMs: Date.now() - startedAt,
      usedHeapMB: round(heap.usedSize / (1024 * 1024)),
      totalHeapMB: round(heap.totalSize / (1024 * 1024)),
      embedderHeapMB: round((heap.embedderHeapUsedSize ?? 0) / (1024 * 1024)),
      backingStorageMB: round((heap.backingStorageSize ?? 0) / (1024 * 1024)),
      nodes: metric("Nodes"),
      documents: metric("Documents"),
      listeners: metric("JSEventListeners"),
    };
  };
  return { init, sample };
}

async function dismissTour(page) {
  const skipButtons = page.locator('button[aria-label="跳过引导"]');
  if (await skipButtons.count()) {
    await skipButtons.last().click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(400);
  }
}

async function setupProject(page, inputVideo) {
  const input = page.locator('input[aria-label="导入媒体"], input[aria-label="Import media"]').first();
  await input.waitFor({ state: "attached", timeout: 30000 });
  await page.waitForTimeout(400);
  await dismissTour(page);

  const mediaTab = page.getByRole("button", { name: "媒体", exact: true }).first();
  if (await mediaTab.count()) {
    await mediaTab.click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(300);
  }

  const importButton = page.getByRole("button", { name: "导入媒体", exact: true }).first();
  let imported = false;
  if (await importButton.count()) {
    try {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 8000 }),
        importButton.click(),
      ]);
      await chooser.setFiles(inputVideo);
      imported = true;
    } catch {
      imported = false;
    }
  }
  if (!imported) await input.setInputFiles(inputVideo);

  const filename = path.basename(inputVideo);
  const thumbnail = page.locator(`img[alt="${filename}"]`).first();
  await thumbnail.waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(300);

  const card = page
    .locator('div[draggable="true"]')
    .filter({ has: page.locator(`img[alt="${filename}"]`) })
    .first();
  const hoverTarget = (await card.count()) ? card : thumbnail;
  await hoverTarget.hover();
  await page.waitForTimeout(300);
  const addButton = page.getByRole("button", { name: "添加到时间线" }).first();
  await addButton.waitFor({ state: "visible", timeout: 10000 });
  await addButton.click({ force: true });

  const matchButton = page.getByRole("button", { name: "匹配视频", exact: true }).first();
  try {
    await matchButton.waitFor({ state: "visible", timeout: 3000 });
    await matchButton.click();
  } catch {
    /* project dimensions already match or dialog not shown */
  }

  await page.waitForFunction(
    () => {
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "导出");
      return Boolean(button && !button.disabled);
    },
    null,
    { timeout: 15000 },
  );
}

async function runPlaybackStress(page, sampler, options, startedAt) {
  if (options.playbackSeconds <= 0) {
    return { requestedSeconds: 0, actualSeconds: 0, avgRafFps: null, minRafFps: null, samples: [] };
  }
  const loopButton = page.locator('button[aria-label="开启循环预览"]').first();
  if (await loopButton.count()) {
    await loopButton.click({ force: true }).catch(() => undefined);
  }
  await page.evaluate(() => {
    const state = { count: 0, active: true };
    window.__openreelStressRaf = state;
    const step = () => {
      if (!state.active) return;
      state.count += 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  const playButton = page.locator('button[aria-label="播放"]').first();
  await playButton.click();
  await page.waitForTimeout(Math.min(1000, options.playbackSeconds * 1000));

  const samples = [];
  const fpsSamples = [];
  const started = Date.now();
  let lastRaf = await page.evaluate(() => window.__openreelStressRaf?.count ?? 0);
  let lastAt = Date.now();
  while (Date.now() - started < options.playbackSeconds * 1000) {
    const remaining = options.playbackSeconds * 1000 - (Date.now() - started);
    await page.waitForTimeout(Math.max(100, Math.min(options.sampleIntervalMs, remaining)));
    const now = Date.now();
    const raf = await page.evaluate(() => window.__openreelStressRaf?.count ?? 0);
    const fps = (raf - lastRaf) / Math.max(0.001, (now - lastAt) / 1000);
    fpsSamples.push(round(fps, 1));
    lastRaf = raf;
    lastAt = now;
    const sample = await sampler.sample("playback");
    sample.rafFps = round(fps, 1);
    samples.push(sample);
  }

  await page.evaluate(() => {
    if (window.__openreelStressRaf) window.__openreelStressRaf.active = false;
  });
  const pauseButton = page.locator('button[aria-label="暂停"]').first();
  if (await pauseButton.count()) {
    await pauseButton.click().catch(() => undefined);
  }
  const avgRafFps = fpsSamples.length ? round(fpsSamples.reduce((sum, value) => sum + value, 0) / fpsSamples.length, 1) : null;
  const minRafFps = fpsSamples.length ? Math.min(...fpsSamples) : null;
  return {
    requestedSeconds: options.playbackSeconds,
    actualSeconds: round((Date.now() - started) / 1000, 1),
    avgRafFps,
    minRafFps,
    fpsSamples,
    samples,
    atMs: Date.now() - startedAt,
  };
}

async function runExportStress(page, sampler, options, downloads, startedAt) {
  const results = [];
  for (let cycle = 1; cycle <= options.exports; cycle += 1) {
    await page
      .waitForFunction(
        () => {
          const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "导出");
          return Boolean(button && !button.disabled);
        },
        null,
        { timeout: 15000 },
      )
      .catch(() => undefined);
    const pre = await sampler.sample(`export-${cycle}-pre`);
    const preDownloads = downloads.length;
    const started = Date.now();
    const exportButton = page.getByRole("button", { name: "导出", exact: true }).last();
    await exportButton.click();
    const dialog = page.locator('[role="dialog"]').last();
    await dialog.waitFor({ state: "visible", timeout: 8000 });
    await dialog.getByRole("button", { name: "导出视频", exact: true }).click();
    const stateHandle = await page.waitForFunction(
      () => {
        const body = document.body.innerText;
        if (body.includes("已保存")) return "complete";
        const error = document.querySelector("button.lg-btn--destructive")?.textContent?.trim();
        if (error) return `error:${error}`;
        return false;
      },
      null,
      { timeout: options.exportTimeoutMs, polling: 100 },
    );
    const state = await stateHandle.jsonValue();
    await stateHandle.dispose();
    const elapsedMs = Date.now() - started;
    if (state !== "complete") {
      throw new Error(`第 ${cycle} 次导出失败: ${String(state).replace(/^error:/, "")}`);
    }
    // `已保存！` auto-resets after ~2s; wait for the next export to be clickable
    // only when there is another cycle, so the last cycle reports faster.
    if (cycle < options.exports) {
      await page
        .waitForFunction(
          () => {
            const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "导出");
            return Boolean(button && !button.disabled);
          },
          null,
          { timeout: 12000 },
        )
        .catch(() => undefined);
    }
    const post = await sampler.sample(`export-${cycle}-post`);
    results.push({
      cycle,
      elapsedMs,
      preUsedHeapMB: pre.usedHeapMB,
      postUsedHeapMB: post.usedHeapMB,
      deltaMB: round(post.usedHeapMB - pre.usedHeapMB),
      nodes: post.nodes,
      listeners: post.listeners,
      downloads: downloads.length - preDownloads,
    });
    console.log(
      `  ✓ 导出 ${cycle}/${options.exports}: ${elapsedMs}ms · heap ${post.usedHeapMB}MB (Δ${round(post.usedHeapMB - pre.usedHeapMB)}MB)`,
    );
  }
  return { results, atMs: Date.now() - startedAt };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const startedAt = Date.now();
  const video = generateTestVideo();
  const outPath = path.resolve(options.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  let previewChild = null;
  let browser = null;
  const report = {
    generatedAt: new Date().toISOString(),
    url: options.url,
    options,
    video: { path: video.input, bytes: video.bytes },
    playback: null,
    exports: null,
    memory: null,
    downloads: [],
    anchorDownloads: [],
    pageErrors: [],
    consoleErrors: [],
    passed: false,
  };
  try {
    const { chromium } = await loadPlaywright();
    previewChild = await ensurePreviewServer(options.url);
    const executablePath = findChromium(options.chromium);
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: !options.headed,
      args: [
        "--enable-unsafe-swiftshader",
        "--autoplay-policy=no-user-gesture-required",
        "--enable-webgl",
        "--use-gl=angle",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    await page.addInitScript(() => {
      window.__openreelStressAnchors = [];
      const originalClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (...args) {
        if (this.download) {
          window.__openreelStressAnchors.push({ download: this.download, href: this.href });
        }
        return originalClick.apply(this, args);
      };
    });
    page.on("pageerror", (error) => report.pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      // The local LLM status probe returns 503 when offline; ignore network
      // availability noise and keep real runtime errors.
      if (/Failed to load resource|503/.test(text)) return;
      report.consoleErrors.push(text);
    });
    page.on("download", async (download) => {
      const target = path.join(video.dir, `export-${report.downloads.length + 1}.mp4`);
      try {
        await download.saveAs(target);
        report.downloads.push({
          filename: download.suggestedFilename(),
          path: target,
          bytes: fs.existsSync(target) ? fs.statSync(target).size : 0,
          atMs: Date.now() - startedAt,
        });
      } catch (error) {
        report.downloads.push({ filename: download.suggestedFilename(), error: String(error?.message ?? error) });
      }
    });

    console.log(`▶ 打开 ${options.url}`);
    await page.goto(options.url, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /新建横版项目|Create Horizontal project/ }).first().click();
    await setupProject(page, video.input);
    console.log(`▶ 项目已就绪（测试视频 ${video.bytes} bytes），开始采样`);

    const sampler = createMemorySampler(context, page, startedAt);
    await sampler.init();
    const baseline = await sampler.sample("baseline");

    console.log(`▶ 播放采样 ${options.playbackSeconds}s ...`);
    report.playback = await runPlaybackStress(page, sampler, options, startedAt);
    if (report.playback.avgRafFps !== null) {
      console.log(`  ✓ 播放完成: ${report.playback.actualSeconds}s · avg rAF ${report.playback.avgRafFps}fps · min ${report.playback.minRafFps}fps`);
    }

    console.log(`▶ 连续导出 ${options.exports} 次 ...`);
    report.exports = await runExportStress(page, sampler, options, report.downloads, startedAt);
    // Give asynchronous download handlers a moment to flush before sampling.
    await page.waitForTimeout(500);
    report.anchorDownloads = await page.evaluate(async () => {
      const entries = window.__openreelStressAnchors ?? [];
      const out = [];
      for (const entry of entries) {
        let bytes = null;
        try {
          const blob = await (await fetch(entry.href)).blob();
          bytes = blob.size;
        } catch {
          bytes = null;
        }
        out.push({ ...entry, bytes });
      }
      return out;
    }).catch(() => []);
    const final = await sampler.sample("final");
    const growthMB = round(final.usedHeapMB - baseline.usedHeapMB);
    report.baseline = baseline;
    report.final = final;
    report.memory = {
      baselineUsedHeapMB: baseline.usedHeapMB,
      finalUsedHeapMB: final.usedHeapMB,
      growthMB,
      maxGrowthMB: options.maxGrowthMb,
      withinThreshold: growthMB <= options.maxGrowthMb,
    };
    report.passed = report.memory.withinThreshold && report.pageErrors.length === 0;
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

    console.log("────────────────────────────────────────────");
    console.log(
      `汇总: 播放 ${report.playback.actualSeconds}s · 导出 ${report.exports.results.length} 次 · heap ${baseline.usedHeapMB}MB → ${final.usedHeapMB}MB (Δ${growthMB}MB, 阈值 ${options.maxGrowthMb}MB)`,
    );
    const generated = report.anchorDownloads.length;
    const totalBytes = report.anchorDownloads.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
    console.log(`导出文件: ${generated} 个 / ${totalBytes} bytes（anchor 触发）· 页面错误: ${report.pageErrors.length} 次`);
    console.log(`报告: ${outPath}`);
    if (!report.passed) {
      if (!report.memory.withinThreshold) console.error(`✖ 内存增长超过阈值: ${growthMB}MB > ${options.maxGrowthMb}MB`);
      if (report.pageErrors.length) console.error(`✖ 页面错误: ${report.pageErrors.slice(0, 3).join("; ")}`);
      process.exitCode = 1;
    }
  } catch (error) {
    report.error = String(error?.message ?? error);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.error(`✖ 压测失败: ${report.error}`);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    stopChild(previewChild);
    if (process.env.OPENREEL_STRESS_KEEP_VIDEO !== "1") {
      try {
        fs.rmSync(video.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

main().catch((error) => {
  console.error(`✖ ${error.message}`);
  if (String(error.message).startsWith("未知参数")) printUsage();
  process.exitCode = 2;
});
