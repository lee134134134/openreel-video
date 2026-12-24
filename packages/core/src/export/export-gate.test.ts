import { describe, expect, it } from "vitest";
import { ExportGate } from "./export-gate";

describe("ExportGate", () => {
  it("allows only one active lease and ignores stale release", () => {
    const gate = new ExportGate();
    expect(gate.isActive()).toBe(false);
    const first = gate.tryAcquire();
    expect(first).not.toBeNull();
    expect(gate.isActive()).toBe(true);
    expect(gate.tryAcquire()).toBeNull();

    const second = gate.tryAcquire();
    expect(second).toBeNull();
    // A stale lease cannot release the active one.
    expect(gate.release({ startTime: 0, framesRendered: 0 })).toBe(false);
    expect(gate.isActive()).toBe(true);

    expect(gate.release(first!)).toBe(true);
    expect(gate.isActive()).toBe(false);
    expect(gate.current()).toBeNull();
  });

  it("allows a new lease after the previous export released or failed", () => {
    const gate = new ExportGate();
    const first = gate.tryAcquire()!;
    gate.release(first);
    const second = gate.tryAcquire();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    gate.release(second!);
    expect(gate.isActive()).toBe(false);
  });
});
