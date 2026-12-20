import { NotFoundException } from "@nestjs/common";
import type { Response } from "express";

/**
 * Compatibility layer for routes that have a canonical replacement.
 *
 * Legacy routes stay reachable for one release cycle, advertise their
 * successor through `Deprecation` / `Sunset` / `Link` headers, and can be
 * switched off entirely with `OPENREEL_LEGACY_API=0`.
 */
export const LEGACY_SUNSET =
  process.env.OPENREEL_LEGACY_SUNSET ?? "Wed, 31 Mar 2027 23:59:59 GMT";

export function legacyApiEnabled(): boolean {
  const flag = String(process.env.OPENREEL_LEGACY_API ?? "1").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(flag);
}

/**
 * Mark a response as deprecated and point at the canonical route.
 * Throws 404 when the compatibility layer is disabled, so the route behaves
 * as if it had already been removed.
 */
export function markLegacy(res: Response, successor: string): void {
  if (!legacyApiEnabled()) {
    throw new NotFoundException(`该接口已下线，请改用 ${successor}`);
  }
  res.setHeader("Deprecation", "true");
  res.setHeader("Sunset", LEGACY_SUNSET);
  res.setHeader("Link", `<${successor}>; rel="successor-version"`);
}
