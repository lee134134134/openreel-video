import { describe, expect, it } from "vitest";
import { resolveWorkerCount } from "./pool-size";

describe("resolveWorkerCount", () => {
  it("keeps one core free for the main thread", () => {
    expect(resolveWorkerCount(4)).toBe(3);
    expect(resolveWorkerCount(10)).toBe(8); // capped at maxWorkers
    expect(resolveWorkerCount(8)).toBe(7);
  });

  it("never goes below one worker", () => {
    expect(resolveWorkerCount(1)).toBe(1);
    expect(resolveWorkerCount(0)).toBe(1);
  });

  it("honours explicit caps and reserves", () => {
    expect(resolveWorkerCount(12, { maxWorkers: 6 })).toBe(6);
    expect(resolveWorkerCount(12, { reserveCores: 2 })).toBe(8);
    expect(resolveWorkerCount(12, { maxWorkers: 4, reserveCores: 2 })).toBe(4);
  });

  it("caps by memory when provided", () => {
    expect(resolveWorkerCount(10, { memoryGb: 4 })).toBe(2);
    expect(resolveWorkerCount(10, { memoryGb: 24 })).toBe(8);
    expect(resolveWorkerCount(10, { memoryGb: 0 })).toBe(8);
  });
});
