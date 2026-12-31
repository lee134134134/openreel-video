import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("server EDL exporter copy", () => {
  it("stays byte-identical to the authoritative core exporter", () => {
    const serverCopy = readFileSync(resolve(__dirname, "edl.ts"), "utf8");
    const coreCopy = readFileSync(resolve(__dirname, "../../../../packages/core/src/interop/edl.ts"), "utf8");
    expect(serverCopy).toBe(coreCopy);
  });
});
