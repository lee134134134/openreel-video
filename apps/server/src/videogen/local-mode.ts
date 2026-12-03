/**
 * Local-only mode: when enabled, every cloud egress path for picture, video,
 * music and speech is disabled. The LLM may still point at a remote gateway;
 * set OPENCODE_BASE_URL to a local OpenAI-compatible server for a fully
 * offline machine.
 */
export function isLocalOnly(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.LOCAL_ONLY ?? env.VIDEOGEN_LOCAL_ONLY ?? "").trim());
}
