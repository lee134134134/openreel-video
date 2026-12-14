/**
 * Lightweight, dependency-free performance recorder for hot paths.
 *
 * Disabled by default. When disabled every entry point short-circuits to the
 * plain call, so instrumentation can stay in production code without cost.
 *
 * Enable with `OPENREEL_PERF=1` (Node) or `globalThis.__OPENREEL_PERF__ = true`
 * (browser/devtools), or `setPerfEnabled(true)` from a dev panel.
 */

export interface PerfSpanStats {
  name: string;
  count: number;
  totalMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface PerfReport {
  enabled: boolean;
  generatedAt: string;
  spans: PerfSpanStats[];
}

/** Bounded per-span sample buffer: enough for p95 without unbounded growth. */
const MAX_SAMPLES_PER_SPAN = 512;

const samples = new Map<string, number[]>();
let enabled = readEnabledFlag();

function readEnabledFlag(): boolean {
  const host = globalThis as {
    __OPENREEL_PERF__?: unknown;
    process?: { env?: Record<string, string | undefined> };
  };
  if (host.__OPENREEL_PERF__ === true || host.__OPENREEL_PERF__ === "1") return true;
  return host.process?.env?.OPENREEL_PERF === "1";
}

function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function isPerfEnabled(): boolean {
  return enabled;
}

export function setPerfEnabled(value: boolean): void {
  enabled = value;
}

export function perfRecord(name: string, ms: number): void {
  if (!enabled || !Number.isFinite(ms) || ms < 0) return;
  let list = samples.get(name);
  if (!list) {
    list = [];
    samples.set(name, list);
  }
  list.push(ms);
  if (list.length > MAX_SAMPLES_PER_SPAN) list.shift();
}

/**
 * Start a span. Returns an end function; when disabled it is a no-op that
 * returns 0, so callers never need to branch.
 */
export function perfBegin(name: string): () => number {
  if (!enabled) return () => 0;
  const start = now();
  return () => {
    const ms = now() - start;
    perfRecord(name, ms);
    return ms;
  };
}

export function perfSpan<T>(name: string, fn: () => T): T {
  if (!enabled) return fn();
  const end = perfBegin(name);
  try {
    return fn();
  } finally {
    end();
  }
}

export async function perfSpanAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled) return fn();
  const end = perfBegin(name);
  try {
    return await fn();
  } finally {
    end();
  }
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length));
  return sorted[index];
}

export function perfSummary(): PerfSpanStats[] {
  const spans: PerfSpanStats[] = [];
  for (const [name, list] of samples) {
    if (list.length === 0) continue;
    const sorted = [...list].sort((a, b) => a - b);
    const totalMs = sorted.reduce((sum, value) => sum + value, 0);
    spans.push({
      name,
      count: sorted.length,
      totalMs,
      meanMs: totalMs / sorted.length,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      maxMs: sorted[sorted.length - 1],
    });
  }
  return spans.sort((a, b) => b.totalMs - a.totalMs);
}

export function resetPerf(): void {
  samples.clear();
}

export function exportPerfReport(): PerfReport {
  return { enabled, generatedAt: new Date().toISOString(), spans: perfSummary() };
}

export function exportPerfJson(space = 2): string {
  return JSON.stringify(exportPerfReport(), null, space);
}
