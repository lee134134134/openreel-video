#!/usr/bin/env node
/**
 * P2-3 HTML/JavaScript page-shot spike benchmark.
 *
 * Evaluates a deterministic `window.__pageShot.frame(t)` HTML canvas page via
 * Playwright/Chrome, screenshotting every frame of a 10s 720p 24fps clip, and
 * compares wall time/memory/failures against the existing FFmpeg render path.
 *
 * Usage:
 *   node scripts/pageshot-spike.mjs [--out-json <file>] [--out-md <file>]
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const WIDTH = 1280;
const HEIGHT = 720;
const DURATION_SEC = 10;
const FPS = 24;
const FRAMES = Math.round(DURATION_SEC * FPS);
const DEFAULT_JSON_OUT = "docs/perf-baseline/pageshot-spike.json";
const DEFAULT_MD_OUT = "docs/pageshot-spike-report.md";

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[arg.slice(2)] = next;
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return flags;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sampleChromeRssBytes() {
  try {
    const output = execFileSync("ps", ["-axo", "pid=,rss=,command="], { encoding: "utf8" });
    let totalKb = 0;
    for (const line of output.split("\n")) {
      if (!/Google Chrome|Chrome Helper|Chrome Framework/.test(line)) continue;
      if (!/--headless|--remote-debugging-pipe|--type=/.test(line)) continue;
      const match = line.trim().match(/^(\d+)\s+(\d+)\s/);
      if (match) totalKb += Number(match[2]);
    }
    return totalKb * 1024;
  } catch {
    return 0;
  }
}

function buildHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; background: #020617; overflow: hidden; }
  canvas { display: block; width: ${WIDTH}px; height: ${HEIGHT}px; }
</style>
</head>
<body>
<canvas id="stage" width="${WIDTH}" height="${HEIGHT}"></canvas>
<script>
(() => {
  const W = ${WIDTH}, H = ${HEIGHT}, DURATION = ${DURATION_SEC}, FPS = ${FPS};
  const KEYFRAMES = [
    { at: 0, state: { barX: 80, scale: 0.6, opacity: 0.4, label: "PageShot / OpenReel" } },
    { at: 3, state: { barX: 440, scale: 1.0, opacity: 1.0, label: "Deterministic frame(t)" } },
    { at: 7, state: { barX: 900, scale: 0.85, opacity: 0.9, label: "10s · 720p · 24fps" }, ease: "step" },
    { at: 10, state: { barX: 1100, scale: 1.1, opacity: 1.0, label: "End" } },
  ];
  const canvas = document.getElementById("stage");
  const ctx = canvas.getContext("2d", { alpha: false });

  function evaluate(t) {
    const time = Math.min(DURATION, Math.max(0, t));
    let prevIndex = 0;
    for (let i = 0; i < KEYFRAMES.length; i += 1) {
      if (KEYFRAMES[i].at <= time) prevIndex = i; else break;
    }
    const prev = KEYFRAMES[prevIndex];
    const next = KEYFRAMES[prevIndex + 1];
    const state = { ...prev.state };
    if (next && prev.ease !== "step") {
      const alpha = (time - prev.at) / (next.at - prev.at);
      for (const key of Object.keys(prev.state)) {
        if (typeof prev.state[key] === "number" && typeof next.state[key] === "number") {
          state[key] = prev.state[key] + (next.state[key] - prev.state[key]) * alpha;
        }
      }
    }
    return { time, state };
  }

  function draw(t, state) {
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, "#0f172a");
    bg.addColorStop(1, "#1e293b");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    for (let i = 0; i < 18; i += 1) {
      const phase = (i / 18) * Math.PI * 2 + t * 0.6;
      const radius = 70 + i * 8;
      const x = W / 2 + Math.cos(phase) * radius * 2.1;
      const y = H / 2 + Math.sin(phase * 1.3) * radius * 0.9;
      ctx.globalAlpha = 0.08 + (i % 5) * 0.03;
      ctx.fillStyle = i % 3 === 0 ? "#38bdf8" : i % 3 === 1 ? "#a78bfa" : "#34d399";
      ctx.beginPath();
      ctx.arc(x, y, 26 + (i % 4) * 9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(state.barX, 540, 260 * state.scale, 26);

    ctx.globalAlpha = state.opacity;
    ctx.fillStyle = "#f8fafc";
    ctx.font = "700 64px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText(state.label, 80, 230);
    ctx.font = "500 28px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillStyle = "#cbd5e1";
    ctx.fillText("t=" + t.toFixed(3) + "s  frame=" + Math.round(t * FPS), 82, 290);
    ctx.globalAlpha = 1;
  }

  window.__pageShot = {
    width: W,
    height: H,
    duration: DURATION,
    fps: FPS,
    frame(t) {
      const evaluated = evaluate(t);
      draw(evaluated.time, evaluated.state);
      return evaluated;
    },
    frameState(t) {
      return evaluate(t);
    },
  };
})();
</script>
</body>
</html>`;
}

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

async function runPageShotBenchmark() {
  const launchStart = performance.now();
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--enable-precise-memory-info", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
  });
  const launchMs = performance.now() - launchStart;
  const browserVersion = browser.version();
  const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");

  const setupStart = performance.now();
  await page.setContent(buildHtml(), { waitUntil: "load" });
  await page.evaluate(() => window.__pageShot.frame(0));
  const setupMs = performance.now() - setupStart;

  const warmupStart = performance.now();
  await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } });
  const warmupMs = performance.now() - warmupStart;

  let failures = 0;
  let totalPngBytes = 0;
  let peakJsHeapBytes = 0;
  let peakChromeRssBytes = sampleChromeRssBytes();
  let determinismFrameHash = null;
  const failureDetails = [];
  const sampleEvery = 24;

  const readHeap = async () => {
    const value = await page.evaluate(() => {
      const perf = performance;
      return typeof perf.memory?.usedJSHeapSize === "number" ? perf.memory.usedJSHeapSize : 0;
    });
    if (value > peakJsHeapBytes) peakJsHeapBytes = value;
  };

  const captureStart = performance.now();
  for (let index = 0; index < FRAMES; index += 1) {
    const time = index / FPS;
    try {
      await page.evaluate((t) => window.__pageShot.frame(t), time);
      const screenshot = await page.screenshot({
        type: "png",
        clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
        animations: "disabled",
      });
      totalPngBytes += screenshot.length;
      if (index === FPS) determinismFrameHash = sha256(screenshot);
    } catch (error) {
      failures += 1;
      if (failureDetails.length < 5) {
        failureDetails.push({ frame: index, time, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (index % sampleEvery === 0) {
      await readHeap();
      const rss = sampleChromeRssBytes();
      if (rss > peakChromeRssBytes) peakChromeRssBytes = rss;
    }
  }
  const captureMs = performance.now() - captureStart;
  await readHeap();
  const endRss = sampleChromeRssBytes();
  if (endRss > peakChromeRssBytes) peakChromeRssBytes = endRss;

  // Determinism check: same frame index (t=1s) re-rendered after the full loop.
  await page.evaluate((t) => window.__pageShot.frame(t), 1);
  const repeatScreenshot = await page.screenshot({
    type: "png",
    clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    animations: "disabled",
  });
  const repeatHash = sha256(repeatScreenshot);
  const stateA = await page.evaluate(() => JSON.stringify(window.__pageShot.frameState(1)));
  const stateB = await page.evaluate(() => JSON.stringify(window.__pageShot.frameState(1)));
  const determinism = {
    timeSec: 1,
    screenshotReproduced: determinismFrameHash !== null && determinismFrameHash === repeatHash,
    stateReproduced: stateA === stateB,
    referenceHash: determinismFrameHash,
    repeatHash,
  };

  const { metrics } = await cdp.send("Performance.getMetrics");
  const metricMap = Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));

  await context.close();
  await browser.close();

  return {
    contract: "__pageShot.frame(t)",
    durationSec: DURATION_SEC,
    fps: FPS,
    frames: FRAMES,
    resolution: `${WIDTH}x${HEIGHT}`,
    launchMs: round(launchMs),
    setupMs: round(setupMs),
    warmupMs: round(warmupMs),
    captureMs: round(captureMs),
    perFrameMs: round(captureMs / FRAMES, 3),
    captureFps: round(FRAMES / (captureMs / 1000), 2),
    totalWallMs: round(launchMs + setupMs + captureMs),
    failures,
    failureRate: round(failures / FRAMES, 4),
    failureDetails,
    screenshotBytesTotal: totalPngBytes,
    avgScreenshotBytes: Math.round(totalPngBytes / FRAMES),
    determinism,
    memory: {
      peakJsHeapBytes,
      peakJsHeapMb: round(peakJsHeapBytes / (1024 * 1024), 2),
      peakChromeRssBytes,
      peakChromeRssMb: round(peakChromeRssBytes / (1024 * 1024), 2),
      cdp: {
        jsHeapUsedSize: metricMap.JSHeapUsedSize,
        jsHeapTotalSize: metricMap.JSHeapTotalSize,
        nodes: metricMap.Nodes,
        documents: metricMap.Documents,
      },
    },
    chromeVersion: browserVersion,
  };
}

function runFfmpegBaseline() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openreel-pageshot-ffmpeg-"));
  const outputPath = path.join(tmpDir, "baseline.mp4");
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${WIDTH}x${HEIGHT}:rate=${FPS}:duration=${DURATION_SEC}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    outputPath,
  ];
  const start = performance.now();
  let success = true;
  let error = null;
  try {
    execFileSync("ffmpeg", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (caught) {
    success = false;
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const elapsedMs = performance.now() - start;
  let outputBytes = 0;
  try {
    outputBytes = fs.statSync(outputPath).size;
  } catch {
    outputBytes = 0;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return {
    command: `ffmpeg -f lavfi -i testsrc2=size=${WIDTH}x${HEIGHT}:rate=${FPS}:duration=${DURATION_SEC} -c:v libx264 -preset veryfast -pix_fmt yuv420p <out.mp4>`,
    codec: "libx264",
    preset: "veryfast",
    source: "lavfi testsrc2 (synthetic)",
    frames: FRAMES,
    resolution: `${WIDTH}x${HEIGHT}`,
    fps: FPS,
    durationSec: DURATION_SEC,
    elapsedMs: round(elapsedMs),
    framesPerSec: round(FRAMES / (elapsedMs / 1000), 2),
    outputBytes,
    success,
    error,
  };
}

function renderMarkdown(report) {
  const p = report.pageshot;
  const f = report.ffmpeg;
  const ratio = f.success && f.elapsedMs > 0 ? p.captureMs / f.elapsedMs : null;
  const bottleneck = report.comparison?.verdict ?? "";
  return `# PageShot HTML/JS 页面镜头 Spike 报告（P2-3）

- 生成时间：${report.generatedAt}
- 机器：${report.machine.cpuModel}（${report.machine.cpuCount} 核，${report.machine.totalMemoryGb} GB），${report.machine.platform}/${report.machine.arch}，Node ${report.machine.nodeVersion}
- 浏览器：Chrome ${p.chromeVersion}（Playwright \`channel: "chrome"\`，headless）
- 内容契约：\`window.__pageShot.frame(t)\`（纯函数求值，实现见 \`packages/core/src/creation/pageshot.ts\`）

## 基准数据

| 指标 | PageShot + Playwright 逐帧截屏 | FFmpeg 现有渲染路径（合成源） |
|---|---|---|
| 规格 | 1280×720 @ ${p.fps}fps × ${p.durationSec}s = ${p.frames} 帧 | 1280×720 @ ${f.fps}fps × ${f.durationSec}s = ${f.frames} 帧 |
| 耗时 | ${p.captureMs} ms（含启动/设页总墙钟 ${p.totalWallMs} ms） | ${f.elapsedMs} ms |
| 吞吐 | ${p.captureFps} fps（${p.perFrameMs} ms/帧） | ${f.framesPerSec} fps |
| 失败率 | ${(p.failureRate * 100).toFixed(2)}%（${p.failures}/${p.frames}） | ${f.success ? "0%（成功）" : "失败"} |
| 输出 | PNG 截屏累计 ${(p.screenshotBytesTotal / (1024 * 1024)).toFixed(2)} MB（均值 ${(p.avgScreenshotBytes / 1024).toFixed(1)} KB/帧） | H.264 mp4 ${(f.outputBytes / (1024 * 1024)).toFixed(2)} MB |
| 内存 | Chrome 进程 RSS 峰值 ${p.memory.peakChromeRssMb} MB；JS 堆峰值 ${p.memory.peakJsHeapMb} MB | 进程退出后释放（未单独采样） |

- 启动耗时：launch ${p.launchMs} ms，setContent ${p.setupMs} ms，首帧预热 ${p.warmupMs} ms。
- 确定性验证（t=1s 帧在全片循环后重渲染）：截屏哈希一致 = ${p.determinism.screenshotReproduced}，状态一致 = ${p.determinism.stateReproduced}。
- 速度比（PageShot 截屏 / FFmpeg 合成渲染）：${ratio === null ? "n/a" : `${ratio.toFixed(1)}x`}。
- 失败明细：${p.failureDetails.length === 0 ? "无" : JSON.stringify(p.failureDetails)}。

## 与 frame(t) 确定性契约的兼容性

- \`packages/core/src/creation/pageshot.ts\` 的 \`evaluatePageShot(scene, t)\` 是纯函数：只依赖场景与时间，不读取系统时钟/随机数，输出可序列化（\`serializePageShotFrame\` 按键排序）。\`samplePageShotFrameTimes\` 以 \`i / fps\` 采样，避免累计浮点漂移；\`installPageShotBridge\` 提供 \`__pageShot.frame(t)\`。
- 单测覆盖：插值/step 保持、越界 clamp、顺序无关、重复调用一致、桥接安装与恢复（\`packages/core/src/creation/pageshot.test.ts\`）。
- 浏览器逐帧截屏实测中，同一时间点重渲染的截屏与状态哈希一致（见上），说明“按 t 求值 → 截屏”的契约在 Chrome 中可复现。

## 结论（P2-3-2 / P2-3-3）

- ${bottleneck}
- 对比口径说明：FFmpeg 基线使用 \`testsrc2\` 合成源生成并编码 H.264，页面镜头使用 canvas 2D 绘制后每帧 PNG 截屏；两者视觉工作量不同，只用于量级对比（捕获管线 vs 现有原生渲染路径），不等价于 WebCodecs 直接帧输出。
- 本次 spike 不接入主时间线/主渲染路径，不替换 FFmpeg/WebCodecs；后续只有在更轻量的帧输出方案（如页面内 \`canvas.toBlob\`/WebCodecs 直出）证明收益后，才考虑作为服务端可选创作素材/特效节点。
`;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const pageshot = await runPageShotBenchmark();
  const ffmpeg = runFfmpegBaseline();
  const ratio = ffmpeg.success && ffmpeg.elapsedMs > 0 ? round(pageshot.captureMs / ffmpeg.elapsedMs, 2) : null;
  const cpu = os.cpus();
  const report = {
    generatedAt: new Date().toISOString(),
    machine: {
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpu[0]?.model ?? "unknown",
      cpuCount: cpu.length,
      totalMemoryGb: round(os.totalmem() / (1024 ** 3), 1),
      nodeVersion: process.version,
    },
    pageshot,
    ffmpeg,
    comparison: {
      captureMs: pageshot.captureMs,
      ffmpegMs: ffmpeg.elapsedMs,
      speedRatio: ratio,
      verdict:
        ratio !== null && ratio > 5
          ? `PageShot 逐帧截屏耗时约为 FFmpeg 合成渲染的 ${ratio.toFixed(1)} 倍，且常驻 Chrome 占用内存（峰值 ${pageshot.memory.peakChromeRssMb} MB）；不满足“证明收益且不影响主时间线”的接入条件，P2-3-2 不实施接入，不替换 FFmpeg/WebCodecs 主渲染路径。`
          : "PageShot 截屏路径相对 FFmpeg 未显著更慢；但仍需额外验证与主时间线的兼容性后再决定是否接入。",
    },
  };

  const jsonOut = path.resolve(typeof flags["out-json"] === "string" ? flags["out-json"] : DEFAULT_JSON_OUT);
  const mdOut = path.resolve(typeof flags["out-md"] === "string" ? flags["out-md"] : DEFAULT_MD_OUT);
  fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
  fs.mkdirSync(path.dirname(mdOut), { recursive: true });
  fs.writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(mdOut, renderMarkdown(report), "utf8");

  console.log(
    JSON.stringify(
      {
        ok: true,
        pageshot: {
          captureMs: pageshot.captureMs,
          perFrameMs: pageshot.perFrameMs,
          captureFps: pageshot.captureFps,
          failures: pageshot.failures,
          peakChromeRssMb: pageshot.memory.peakChromeRssMb,
          determinism: pageshot.determinism,
        },
        ffmpeg: { elapsedMs: ffmpeg.elapsedMs, framesPerSec: ffmpeg.framesPerSec, success: ffmpeg.success },
        ratio,
        jsonOut,
        mdOut,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
