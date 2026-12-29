import { describe, expect, it } from "vitest";
import { isAllowedFreeOpenCodeRoute } from "./orchestration.service";

describe("orchestration model route policy", () => {
  it("allows only free model ids on the official OpenCode host", () => {
    expect(isAllowedFreeOpenCodeRoute(
      "https://opencode.ai/inference/go/openai/v1",
      "subq-savant-1.4-free",
    )).toBe(true);
    expect(isAllowedFreeOpenCodeRoute(
      "https://opencode.ai.attacker.test/inference/go/openai/v1",
      "subq-savant-1.4-free",
    )).toBe(false);
    expect(isAllowedFreeOpenCodeRoute(
      "https://opencode.ai/inference/go/openai/v1",
      "paid-model",
    )).toBe(false);
    expect(isAllowedFreeOpenCodeRoute(
      "https://provider.test/v1",
      "provider-free",
    )).toBe(false);
  });
});
