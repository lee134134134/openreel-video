import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceUnavailableException } from "@nestjs/common";
import { ModelsController } from "./models.controller";
import type { OpencodeClient } from "./opencode.client";
import type { StorageService } from "../storage/storage.service";

const goUrl = "https://opencode.ai/inference/go/openai/v1";
const personalUrl = "https://opencode.ai/inference/openai/v1";

function controller(): ModelsController {
  const primary = {
    baseUrl: goUrl,
    apiKey: "go-secret",
    model: "paid-default",
    freeModel: "paid-default",
    freeModels: ["subq-savant-1.4-free", "paid-primary"],
  };
  const fallback = {
    baseUrl: personalUrl,
    apiKey: "personal-secret",
    model: "paid-fallback",
    freeModel: "paid-fallback",
    freeModels: ["iceman-free", "paid-secondary"],
  };
  const client = {
    config: primary,
    fallback,
    activeAccount: primary,
    activeModel: "paid-default",
    keyConfigured: true,
  } as unknown as OpencodeClient;
  return new ModelsController(client, {} as StorageService);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ModelsController free-only model surface", () => {
  it("returns only OpenCode free ids from model lists and connection details", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const go = String(input).includes("/go/");
      return new Response(JSON.stringify({
        data: go
          ? [{ id: "subq-savant-1.4-free" }, { id: "paid-primary" }]
          : [{ id: "iceman-free" }, { id: "paid-secondary" }],
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const subject = controller();

    const models = await subject.models();
    expect(models.map((model) => model.id)).toEqual(["subq-savant-1.4-free", "iceman-free"]);
    expect(models.every((model) => model.id.endsWith("-free"))).toBe(true);

    const connection = await subject.connection();
    expect(connection.model).toBe("subq-savant-1.4-free");
    expect(connection.freeModels).toEqual(["subq-savant-1.4-free", "iceman-free"]);
    expect(connection.fallback).toMatchObject({
      baseUrl: personalUrl,
      model: "iceman-free",
      keyConfigured: true,
    });
  });

  it("does not report a paid configured model when the free pool is empty", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "paid-model" }, { id: "free-model-preview" }],
    }), { status: 200 })));

    const client = {
      config: {
        baseUrl: goUrl,
        apiKey: "go-secret",
        model: "paid-model",
        freeModel: undefined,
        freeModels: undefined,
      },
      fallback: undefined,
      activeAccount: { baseUrl: goUrl, apiKey: "go-secret", model: "paid-model" },
      activeModel: "paid-model",
      keyConfigured: true,
    } as unknown as OpencodeClient;
    await expect(new ModelsController(client, {} as StorageService).connection())
      .rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
