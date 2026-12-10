import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("./desktop-theme.css", import.meta.url)), "utf8");

describe("desktop-theme.css", () => {
  it("scopes overrides under .openreel-desktop", () => {
    expect(css).toContain(".openreel-desktop");
  });
  it("uses the Apple liquid-glass language, not the old emerald/charcoal retint", () => {
    expect(css).toContain("--lg-glass-bg-thin");
    expect(css).toContain("backdrop-filter");
    expect(css).not.toMatch(/--accent:\s*oklch/);
  });
  it("keeps the desktop geometry tokens", () => {
    for (const token of ["--topbar-h", "--titlebar-h", "--toolnav-h"]) {
      expect(css).toContain(`${token}:`);
    }
  });
});
