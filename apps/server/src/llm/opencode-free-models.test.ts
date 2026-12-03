import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isFreeModel,
  OPENCODE_GO_URL,
  OPENCODE_PERSONAL_URL,
  pickFreeModel,
  resolveOpencodeAccounts,
  type ResolvedOpencodeAccounts,
} from "./opencode-free-models";

vi.mock("./opencode-auth", () => ({ storedOpencodeKey: () => undefined }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("opencode free model discovery", () => {
  it("detects and prefers free model ids", () => {
    expect(isFreeModel("deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeModel("gemini-4-neon")).toBe(false);
    expect(pickFreeModel(["gemini-4-neon", "hy4-flash-free", "beam-free"])).toBe("hy4-flash-free");
    expect(pickFreeModel(["beam-free", "hy4-flash-free"], "beam-free")).toBe("beam-free");
  });

  it("connects Go as primary and personal as fallback with free models", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      const models = url.includes("/go/")
        ? [{ id: "deepseek-v4.1-flash" }, { id: "hy4-flash-free" }]
        : [{ id: "deepseek-v4.1-flash-free" }, { id: "gpt-6.2-sol" }];
      return new Response(JSON.stringify({ data: models }), { status: 200 });
    }));

    const resolved = (await resolveOpencodeAccounts({
      baseUrl: OPENCODE_PERSONAL_URL,
      apiKey: "test-key",
      model: "old-model",
    })) as ResolvedOpencodeAccounts;

    // Primary is the Go account; fallback is the personal account.
    expect(resolved.primary.baseUrl).toBe(OPENCODE_GO_URL);
    expect(resolved.primary.model).toBe("hy4-flash-free");
    expect(resolved.fallback?.baseUrl).toBe(OPENCODE_PERSONAL_URL);
    expect(resolved.fallback?.model).toBe("deepseek-v4.1-flash-free");
  });

  it("keeps every free model from both accounts in one pool", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      const models = url.includes("/go/")
        ? [
            { id: "hy4" },
            { id: "hy4-flash-free" },
            { id: "deepseek-v4.1-flash-free" },
            { id: "glm-5.3-flash-free" },
          ]
        : [
            { id: "deepseek-v4.1-flash-free" },
            { id: "mimo-v2.6-flash-free" },
            { id: "gpt-6.2-sol" },
          ];
      return new Response(JSON.stringify({ data: models }), { status: 200 });
    }));

    const resolved = await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "test-key",
      model: "hy4",
    });

    expect(resolved.primary.freeModels).toEqual([
      "hy4-flash-free",
      "deepseek-v4.1-flash-free",
      "glm-5.3-flash-free",
    ]);
    expect(resolved.fallback?.freeModels).toEqual([
      "deepseek-v4.1-flash-free",
      "mimo-v2.6-flash-free",
    ]);
    // Duplicate ids across accounts are kept once in the display pool.
    expect(resolved.freeModels).toEqual([
      "hy4-flash-free",
      "deepseek-v4.1-flash-free",
      "glm-5.3-flash-free",
      "mimo-v2.6-flash-free",
    ]);
  });

  it("ignores a configured paid Go model when a free sibling exists", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      const models = url.includes("/go/")
        ? [{ id: "hy4" }, { id: "hy4-flash-free" }]
        : [{ id: "deepseek-v4.1-flash-free" }];
      return new Response(JSON.stringify({ data: models }), { status: 200 });
    }));

    const resolved = (await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "test-key",
      model: "hy4",
    })) as ResolvedOpencodeAccounts;

    // Primary's model is advanced to the free sibling.
    expect(resolved.primary.model).toBe("hy4-flash-free");
    expect(resolved.primary.freeModel).toBe("hy4-flash-free");
  });

  it("starts on personal when Go rejects discovery with 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      if (String(input).includes("/go/")) {
        return new Response("subscription required", { status: 403 });
      }
      return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-free" }] }), { status: 200 });
    }));

    const resolved = await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "go-key",
      model: "hy4-flash-free",
    });

    expect(resolved.primary.baseUrl).toBe(OPENCODE_PERSONAL_URL);
    expect(resolved.primary.model).toBe("deepseek-v4.1-flash-free");
    expect(resolved.fallback?.baseUrl).toBe(OPENCODE_GO_URL);
  });
});
