import { afterEach, describe, expect, it } from "vitest";
import { NotFoundException } from "@nestjs/common";
import type { Response } from "express";
import { LEGACY_SUNSET, legacyApiEnabled, markLegacy } from "./legacy-api";

function fakeResponse() {
  const headers = new Map<string, string>();
  return {
    headers,
    res: {
      setHeader: (name: string, value: string) => headers.set(name, value),
    } as unknown as Response,
  };
}

describe("legacy-api compatibility layer", () => {
  const original = process.env.OPENREEL_LEGACY_API;

  afterEach(() => {
    if (original === undefined) delete process.env.OPENREEL_LEGACY_API;
    else process.env.OPENREEL_LEGACY_API = original;
  });

  it("marks legacy responses with Deprecation, Sunset and Link headers", () => {
    delete process.env.OPENREEL_LEGACY_API;
    expect(legacyApiEnabled()).toBe(true);
    const { headers, res } = fakeResponse();
    markLegacy(res, "/api/tts/synthesize");
    expect(headers.get("Deprecation")).toBe("true");
    expect(headers.get("Sunset")).toBe(LEGACY_SUNSET);
    expect(headers.get("Link")).toBe('</api/tts/synthesize>; rel="successor-version"');
  });

  it.each(["0", "false", "off", "no"])("turns legacy routes into 404 when disabled (%s)", (flag) => {
    process.env.OPENREEL_LEGACY_API = flag;
    expect(legacyApiEnabled()).toBe(false);
    const { res } = fakeResponse();
    expect(() => markLegacy(res, "/api/tts/synthesize")).toThrow(NotFoundException);
  });
});
