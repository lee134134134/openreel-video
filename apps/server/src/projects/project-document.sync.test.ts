import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("server project-document copy", () => {
  it("stays byte-identical to the authoritative core reader", () => {
    const serverCopy = readFileSync(resolve(__dirname, "project-document.ts"), "utf8");
    const coreCopy = readFileSync(resolve(__dirname, "../../../../packages/core/src/storage/project-document.ts"), "utf8");
    expect(serverCopy).toBe(coreCopy);
  });
});
