import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isFreeModel,
  OPENCODE_GO_URL,
  OPENCODE_PERSONAL_URL,
  isOpenCodeBaseUrl,
  orderFreeModels,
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
    expect(isFreeModel("model-free-variant")).toBe(false);
    expect(isFreeModel("gemini-4-neon")).toBe(false);
    expect(isOpenCodeBaseUrl(OPENCODE_GO_URL)).toBe(true);
    expect(isOpenCodeBaseUrl("https://opencode.ai.attacker.example/v1")).toBe(false);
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

  it("prioritizes subq and iceman free models by default and keeps the rest as fallback", () => {
    expect(
      orderFreeModels([
        "hy4-flash-free",
        "iceman-contributor-free",
        "subq-savant-1.4-free",
        "iceman-free",
      ]),
    ).toEqual([
      "subq-savant-1.4-free",
      "iceman-contributor-free",
      "iceman-free",
      "hy4-flash-free",
    ]);
  });

  it("honors OPENCODE_PREFERRED_MODELS ordering", () => {
    const previous = process.env.OPENCODE_PREFERRED_MODELS;
    process.env.OPENCODE_PREFERRED_MODELS = "iceman,subq";
    try {
      expect(orderFreeModels(["subq-savant-1.4-free", "iceman-free"])).toEqual([
        "iceman-free",
        "subq-savant-1.4-free",
      ]);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_PREFERRED_MODELS;
      else process.env.OPENCODE_PREFERRED_MODELS = previous;
    }
  });

  it("auto-connects the preferred subq/iceman free models as the primary model", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "hy4-flash-free" }, { id: "iceman-free" }, { id: "subq-savant-1.4-free" }],
    }), { status: 200 })));

    const resolved = await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "test-key",
      model: "hy4",
    });

    expect(resolved.primary.model).toBe("subq-savant-1.4-free");
    expect(resolved.primary.freeModels).toEqual([
      "subq-savant-1.4-free",
      "iceman-free",
      "hy4-flash-free",
    ]);
    expect(resolved.freeModels.slice(0, 3)).toEqual([
      "subq-savant-1.4-free",
      "iceman-free",
      "hy4-flash-free",
    ]);
  });

  it("picks the subq max variant first and falls back to iceman when subq is unavailable", () => {
    expect(orderFreeModels(["subq-savant-1.4-free", "subq-max-free", "iceman-free", "hy4-flash-free"])).toEqual([
      "subq-max-free",
      "subq-savant-1.4-free",
      "iceman-free",
      "hy4-flash-free",
    ]);
    // No subq advertised: iceman takes over before every other free model.
    expect(orderFreeModels(["hy4-flash-free", "iceman-free", "deepseek-v4.1-flash-free"])).toEqual([
      "iceman-free",
      "hy4-flash-free",
      "deepseek-v4.1-flash-free",
    ]);
  });

  it("does not retain a paid configured model when discovery fails or advertises no free ids", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "paid-model" }, { id: "model-free-variant" }],
    }), { status: 200 })));

    const resolved = await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "test-key",
      model: "paid-model",
      fallback: {
        baseUrl: OPENCODE_PERSONAL_URL,
        apiKey: "personal-key",
        model: "paid-fallback",
      },
    });

    expect(resolved.primary.model).toBe("");
    expect(resolved.fallback?.model).toBe("");
    expect(resolved.freeModels).toEqual([]);
    expect(resolved.fallbacks).toEqual([]);
  });

  it("ignores configured non-OpenCode fallback providers and never probes them", async () => {
    const fetchMock = vi.fn(async (_input: string | URL) => new Response(JSON.stringify({
      data: [{ id: "subq-savant-1.4-free" }, { id: "paid-model" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const resolved = await resolveOpencodeAccounts({
      baseUrl: OPENCODE_GO_URL,
      apiKey: "test-key",
      model: "paid-model",
      fallback: {
        baseUrl: "https://provider.example/v1",
        apiKey: "provider-key",
        model: "provider-model-free",
      },
    });

    expect(resolved.freeModels).toEqual(["subq-savant-1.4-free"]);
    expect(resolved.fallbacks).toEqual([]);
    expect(fetchMock.mock.calls.every(([input]) => String(input).includes("opencode.ai"))).toBe(true);
  });
});
