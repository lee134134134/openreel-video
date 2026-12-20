import { beforeEach, describe, expect, it } from "vitest";
import { ttsWorkspaceId } from "./tts";

describe("ttsWorkspaceId", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("reuses the same workspace id across calls and page instances", () => {
    const first = ttsWorkspaceId();
    const second = ttsWorkspaceId();

    expect(first).toBe(second);
    expect(localStorage.getItem("openreel-tts-workspace")).toBe(first);
  });

  it("keeps an id that was stored by an earlier page load", () => {
    localStorage.setItem("openreel-tts-workspace", "kept-id");

    expect(ttsWorkspaceId()).toBe("kept-id");
  });
});
