import { describe, expect, it } from "vitest";
import { selectPreferredTts } from "./adapter-context";
import type { TtsAdapter } from "@openreel/plugin-sdk";

function fake(id: string): TtsAdapter {
  return { id, label: id, voices: async () => [], synthesize: async () => ({ audioPath: "", durationSec: 0, voiceId: "v", text: "" }) };
}

describe("selectPreferredTts", () => {
  it("prefers indexTTS2 when present", () => {
    const adapters = [new (class { id = "mock"; label = "m"; voices = async () => []; synthesize = async () => ({ audioPath: "", durationSec: 0, voiceId: "v", text: "" }); })() as TtsAdapter, fake("indextts2")];
    expect(selectPreferredTts(adapters).id).toBe("indextts2");
  });

  it("falls back to mock when indexTTS2 missing", () => {
    const adapters = [fake("mock")];
    expect(selectPreferredTts(adapters).id).toBe("mock");
  });
});
