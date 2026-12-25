#!/usr/bin/env node
/**
 * Unified performance gate entry (V1/V5).
 *
 * Runs the core benchmark suite, writes a machine-readable report and compares
 * it against the checked-in baseline for the current platform/architecture.
 *
 * Usage:
 *   node scripts/verify/perf.mjs
 *   node scripts/verify/perf.mjs --baseline=docs/perf-baseline/core-m6-arm64.json
 *   node scripts/verify/perf.mjs --threshold=0.15 --out=/tmp/core-perf.json --keep
 *
 * Defaults:
 *   baseline = docs/perf-baseline/core-m6-arm64.json on darwin/arm64
 *              docs/perf-baseline/core-intel-x64.json otherwise
 *   out      = <os.tmpdir()>/openreel-perf-<pid>.json (removed unless --keep)
 *   threshold= 0.15 (15%)
 *
 * Exit codes: 0 pass, 1 regression or bench failure, 2 usage/IO error.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");

function parseArgs(argv) {
  const options = {
    baseline: null,
    out: null,
    threshold: 0.15,
    keep: false,
  };
  for (const arg of argv) {
    if (arg === "--keep") options.keep = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--baseline=")) options.baseline = arg.slice("--baseline=".length);
    else if (arg.startsWith("--out=")) options.out = arg.slice("--out=".length);
    else if (arg.startsWith("--threshold=")) options.threshold = Number(arg.slice("--threshold=".length));
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!Number.isFinite(options.threshold) || options.threshold < 0) {
    throw new Error("--threshold 必须是非负数字");
  }
  return options;
}

function defaultBaseline() {
  return process.platform === "darwin" && process.arch === "arm64"
    ? "docs/perf-baseline/core-m6-arm64.json"
    : "docs/perf-baseline/core-intel-x64.json";
}

function printUsage() {
  console.log(`性能回归门禁（V1/V5）

用法: node scripts/verify/perf.mjs [选项]

选项:
  --baseline <file>   基线 JSON（默认按平台选择 docs/perf-baseline/core-*.json）
  --out <file>        当前报告输出路径（默认写入系统临时目录）
  --threshold <ratio> 允许的回退阈值（默认 0.15）
  --keep              对比后保留临时报告文件
  --help              显示帮助`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const baseline = options.baseline ?? defaultBaseline();
  const baselinePath = path.resolve(ROOT, baseline);
  if (!fs.existsSync(baselinePath)) {
    console.error(`✖ 基线不存在: ${baselinePath}`);
    process.exitCode = 2;
    return;
  }
  const cleanup = !options.out && !options.keep;
  const outFile = options.out
    ? path.resolve(ROOT, options.out)
    : path.join(os.tmpdir(), `openreel-perf-${process.pid}.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  console.log(`▶ 运行核心性能基准（基线 ${baseline}）...`);
  const bench = spawnSync("pnpm", ["-C", "packages/core", "perf:report"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, PERF_OUT: outFile },
    shell: process.platform === "win32",
  });
  if (bench.status !== 0) {
    console.error(`✖ 性能基准执行失败 (exit ${bench.status ?? "signal"})`);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(outFile)) {
    console.error(`✖ 未生成性能报告: ${outFile}`);
    process.exitCode = 2;
    return;
  }

  const compare = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "packages/core/perf/compare.mjs"),
      baseline,
      outFile,
      "--threshold",
      String(options.threshold),
    ],
    { cwd: ROOT, stdio: "inherit" },
  );
  process.exitCode = compare.status ?? 1;
  console.log(`当前报告: ${outFile}${cleanup ? "（对比通过后自动清理）" : ""}`);
  if (cleanup && process.exitCode === 0) {
    try {
      fs.rmSync(outFile, { force: true });
    } catch {
      /* best effort */
    }
  }
}

try {
  main();
} catch (error) {
  console.error(`✖ ${error.message}`);
  if (String(error.message).startsWith("未知参数")) printUsage();
  process.exitCode = 2;
}
