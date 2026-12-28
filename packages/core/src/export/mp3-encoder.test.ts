import { beforeEach, describe, expect, it, vi } from "vitest";

const { registerMp3Encoder } = vi.hoisted(() => ({
  registerMp3Encoder: vi.fn(),
}));

vi.mock("@mediabunny/mp3-encoder", () => ({ registerMp3Encoder }));

import { ensureMp3EncoderRegistered } from "./mp3-encoder";

describe("MP3 encoder registration", () => {
  beforeEach(() => {
    registerMp3Encoder.mockClear();
  });

  it("loads and registers the MP3 encoder once for repeated exports", async () => {
    await ensureMp3EncoderRegistered();
    await ensureMp3EncoderRegistered();

    expect(registerMp3Encoder).toHaveBeenCalledOnce();
  });
});
