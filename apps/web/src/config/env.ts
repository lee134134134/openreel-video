import { z } from "zod";

/**
 * Runtime-validated Vite environment.
 *
 * Keep this schema in sync with the `VITE_*` variables documented in
 * `.env.example`. Invalid input falls back to production-safe defaults
 * instead of crashing the editor at boot.
 */
const envSchema = z.object({
  DEV: z.boolean(),
  PROD: z.boolean(),
  MODE: z.string(),
  VITE_OPENREEL_CLOUD_URL: z.string().trim().optional().default(""),
});

const result = envSchema.safeParse(import.meta.env);

if (!result.success) {
  console.warn("[env] invalid Vite environment", z.treeifyError(result.error));
}

export const env = result.success
  ? result.data
  : { DEV: false, PROD: true, MODE: "production", VITE_OPENREEL_CLOUD_URL: "" };
