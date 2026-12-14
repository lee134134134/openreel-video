#!/usr/bin/env node
/**
 * Compare two JSON bench reports produced by perf/json-reporter.mjs.
 *
 *   node perf/compare.mjs <baseline.json> <current.json> [--threshold 0.15]
 *
 * Matching key is `suite > name` (falling back to `name`). Throughput (hz) is
 * the primary metric; a drop larger than the threshold fails the gate.
 * Exit codes: 0 pass, 1 regression, 2 usage/IO error.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.INIT_CWD ?? process.cwd();
const resolve = (file) => path.resolve(ROOT, file);

function parse(argv) {
  const [baseline, current, ...rest] = argv;
  let threshold = 0.15;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--threshold") threshold = Number(rest[i + 1]);
    else if (rest[i].startsWith("--threshold=")) threshold = Number(rest[i].slice("--threshold=".length));
  }
  return { baseline, current, threshold };
}

function key(bench) {
  return bench.suite ? `${bench.suite} > ${bench.name}` : bench.name;
}

function main() {
  const { baseline, current, threshold } = parse(process.argv.slice(2));
  if (!baseline || !current || !Number.isFinite(threshold) || threshold < 0) {
    console.error("用法: node perf/compare.mjs <baseline.json> <current.json> [--threshold 0.15]");
    process.exitCode = 2;
    return;
  }

  const load = (file) => {
    try {
      return JSON.parse(fs.readFileSync(resolve(file), "utf8"));
    } catch (error) {
      console.error(`✖ 无法读取 ${file}: ${error.message}`);
      process.exitCode = 2;
      return null;
    }
  };
  const base = load(baseline);
  const next = load(current);
  if (!base || !next) return;

  const baseMap = new Map(base.benchmarks.map((bench) => [key(bench), bench]));
  const regressions = [];
  const improved = [];
  const noisy = [];
  const missing = [];

  for (const bench of next.benchmarks) {
    const id = key(bench);
    const before = baseMap.get(id);
    if (!before) {
      missing.push(id);
      continue;
    }
    const delta = before.hz > 0 ? (bench.hz - before.hz) / before.hz : 0;
    // A delta smaller than the combined margin of error is scheduler noise,
    // not a regression (these benches run on shared CI/dev machines).
    const noise = ((before.rme ?? 0) + (bench.rme ?? 0)) / 100;
    const significant = Math.abs(delta) > Math.max(threshold, noise);
    if (delta < -threshold) {
      if (significant) regressions.push({ id, delta, before: before.hz, after: bench.hz });
      else noisy.push({ id, delta, noise, before: before.hz, after: bench.hz });
    } else if (delta > threshold && significant) {
      improved.push({ id, delta, before: before.hz, after: bench.hz });
    }
  }

  console.log(`基线: ${baseline}`);
  console.log(`当前: ${current}`);
  console.log(`阈值: ${(threshold * 100).toFixed(0)}% · 对比 ${next.benchmarks.length} 项`);
  for (const item of improved) {
    console.log(`↑ ${item.id}: ${item.before.toFixed(0)} → ${item.after.toFixed(0)} hz (+${(item.delta * 100).toFixed(1)}%)`);
  }
  for (const item of regressions) {
    console.log(`↓ ${item.id}: ${item.before.toFixed(0)} → ${item.after.toFixed(0)} hz (${(item.delta * 100).toFixed(1)}%)`);
  }
  for (const item of noisy) {
    console.log(
      `~ ${item.id}: ${(item.delta * 100).toFixed(1)}% 但误差 ±${(item.noise * 100).toFixed(1)}%，按噪声忽略`,
    );
  }
  if (missing.length) console.log(`? 基线中缺少: ${missing.join(", ")}`);

  if (regressions.length) {
    console.error(`✖ ${regressions.length} 项性能回退超过阈值`);
    process.exitCode = 1;
  } else {
    console.log("✓ 没有超过阈值的性能回退");
  }
}

main();
