import { describe, it, expect } from "vitest";
import { isLocalOnly } from "./local-mode";
import { readImageGenConfig } from "./image-generation.client";
import { readVideoGenConfig } from "./video-generation.client";
import { readComfyUiConfig } from "./comfyui/client";

describe("local-only mode", () => {
  it("recognizes both flag names", () => {
    expect(isLocalOnly({ LOCAL_ONLY: "1" })).toBe(true);
    expect(isLocalOnly({ VIDEOGEN_LOCAL_ONLY: "true" })).toBe(true);
    expect(isLocalOnly({ LOCAL_ONLY: "0" })).toBe(false);
    expect(isLocalOnly({})).toBe(false);
  });

  it("disables cloud image and video providers", () => {
    const env = {
      LOCAL_ONLY: "1",
      IMAGE_BASE_URL: "https://api.example.com",
      IMAGE_API_KEY: "k",
      VIDEO_BASE_URL: "https://api.example.com",
      VIDEO_API_KEY: "k",
    };
    expect(readImageGenConfig(env)).toBeUndefined();
    expect(readVideoGenConfig(env)).toBeUndefined();
  });

  it("keeps local ComfyUI enabled", () => {
    const env = {
      LOCAL_ONLY: "1",
      COMFYUI_BASE_URL: "http://127.0.0.1:8188",
      COMFYUI_WORKFLOW_DIR: "/tmp/workflows",
    };
    const config = readComfyUiConfig(env);
    expect(config).toBeDefined();
    expect(config!.baseUrl).toBe("http://127.0.0.1:8188");
  });
});
