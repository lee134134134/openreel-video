/**
 * Minimal Vitest bench reporter that writes machine-readable results.
 *
 * Usage:
 *   PERF_OUT=docs/perf-baseline/core-intel-x64.json \
 *     pnpm --filter @openreel/core exec vitest bench --run \
 *       --reporter=default --reporter=./perf/json-reporter.mjs
 *
 * The output shape is stable: { generatedAt, benchmarks: [{ file, name, hz, mean, ... }] }.
 */
import fs from "node:fs";
import path from "node:path";

export default class JsonBenchReporter {
  onFinished(files = []) {
    const benchmarks = [];
    const walk = (task, file) => {
      const result = task?.result?.benchmark;
      if (task?.meta?.benchmark && result) {
        const { samples, ...stats } = result;
        benchmarks.push({
          file,
          suite: task.suite?.name ?? null,
          name: task.name,
          sampleCount: Array.isArray(samples) ? samples.length : samples,
          ...stats,
        });
      }
      for (const child of task?.tasks ?? []) walk(child, file);
    };
    for (const file of files) walk(file, file.filepath);

    const out = path.resolve(
      process.env.INIT_CWD ?? process.cwd(),
      process.env.PERF_OUT ?? "perf-results.json",
    );
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(
      out,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), benchmarks }, null, 2)}\n`,
    );
    console.log(`[perf] wrote ${benchmarks.length} benchmarks to ${out}`);
  }
}
