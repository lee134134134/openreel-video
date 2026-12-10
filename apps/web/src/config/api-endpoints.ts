/**
 * Centralized API endpoint configuration.
 *
 * All external service URLs should be defined here so they can be
 * swapped for different environments or self-hosted instances.
 */

import { env } from "./env";

const isDev = env.DEV;

/**
 * OpenReel cloud services (template gallery / sharing).
 *
 * The local stack runs indexTTS2 on :8787, so the old dev default
 * (http://localhost:8787) collided with it: every browser fetch to the
 * "cloud" was actually answered by indexTTS2 without CORS headers and
 * surfaced as `TypeError: Failed to fetch`.
 *
 * Cloud features stay disabled in dev unless VITE_OPENREEL_CLOUD_URL points
 * at a reachable cloud instance.
 */
const cloudOverride = env.VITE_OPENREEL_CLOUD_URL;

export const OPENREEL_CLOUD_URL = (
  cloudOverride || (isDev ? "" : "https://api.openreel.video")
).replace(/\/+$/, "");

/** Whether template sharing / sharing upload has a cloud backend at all. */
export const isOpenReelCloudConfigured = OPENREEL_CLOUD_URL.length > 0;

/**
 * Third-party API base URLs.
 * These are used by the api-proxy service in dev mode (direct calls)
 * and by the Cloudflare Pages Function proxy in production.
 * Application code should use apiFetch() from services/api-proxy.ts
 * instead of importing these directly.
 */
