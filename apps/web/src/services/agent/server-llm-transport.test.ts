import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAIConnectionStore } from "../../stores/ai-connection-store";
import { autoConnectServerModel, makeServerLLMClient } from "./server-llm-transport";

const connection = {
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  model: "hy4-flash-free",
  freeModel: "hy4-flash-free",
  freeModels: ["hy4-flash-free", "deepseek-v4.1-flash-free"],
  keyConfigured: true,
  fallback: {
    baseUrl: "https://opencode.ai/inference/openai/v1",
    model: "deepseek-v4.1-flash-free",
    keyConfigured: true,
  },
};

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }) as Response;

beforeEach(() => {
  useAIConnectionStore.getState().configure({ mode: "server", model: "", apiKey: "" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("server free-model transport", () => {
  it("auto-selects the free OpenCode Go model without a browser key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(connection)));

    const model = await autoConnectServerModel();

    expect(model).toBe("hy4-flash-free");
    expect(useAIConnectionStore.getState()).toMatchObject({
      mode: "server",
      model: "hy4-flash-free",
      apiKey: "",
      baseUrl: connection.baseUrl,
    });
  });

  it("refuses to connect when the server lacks an OpenCode Go key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ...connection, keyConfigured: false, model: "" })));

    await expect(autoConnectServerModel()).rejects.toThrow(/密钥/);
  });

  it("sends editing requests through the server proxy", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const client = makeServerLLMClient("hy4-flash-free");
    const result = await client.complete({
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });

    expect(result.text).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/api/llm/chat");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "hy4-flash-free" });
  });
});
