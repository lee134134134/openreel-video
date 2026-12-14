import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  exportPerfReport,
  perfBegin,
  perfRecord,
  perfSpan,
  perfSpanAsync,
  perfSummary,
  resetPerf,
  setPerfEnabled,
} from "./recorder";

describe("PerfRecorder", () => {
  beforeEach(() => {
    setPerfEnabled(false);
    resetPerf();
  });

  afterEach(() => {
    setPerfEnabled(false);
    resetPerf();
  });

  it("is a no-op when disabled", () => {
    let calls = 0;
    const result = perfSpan("work", () => {
      calls += 1;
      return 42;
    });
    expect(result).toBe(42);
    expect(calls).toBe(1);
    expect(perfSummary()).toEqual([]);
    expect(perfBegin("work")()).toBe(0);
    perfRecord("work", 10);
    expect(perfSummary()).toEqual([]);
  });

  it("records samples and aggregates percentiles when enabled", async () => {
    setPerfEnabled(true);
    perfSpan("work", () => undefined);
    await perfSpanAsync("work", async () => undefined);
    perfRecord("work", 10);
    perfRecord("work", 30);

    const [stats] = perfSummary();
    expect(stats.name).toBe("work");
    expect(stats.count).toBe(4);
    expect(stats.maxMs).toBe(30);
    expect(stats.p50Ms).toBeGreaterThanOrEqual(0);
    expect(stats.p95Ms).toBeLessThanOrEqual(30);
    expect(exportPerfReport().spans).toHaveLength(1);
  });

  it("bounds the number of samples per span", () => {
    setPerfEnabled(true);
    for (let i = 0; i < 600; i += 1) perfRecord("work", i);
    const [stats] = perfSummary();
    expect(stats.count).toBe(512);
    expect(stats.maxMs).toBe(599);
  });
});
