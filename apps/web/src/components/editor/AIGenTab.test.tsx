import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUIStore } from "../../stores/ui-store";
import { AIGenTab } from "./AIGenTab";

describe("AIGenTab", () => {
  beforeEach(() => {
    useUIStore.getState().setChatMode("edit");
    useUIStore.getState().setPanelVisible("agentChat", false);
  });

  afterEach(() => {
    cleanup();
    useUIStore.getState().setChatMode("edit");
    useUIStore.getState().setPanelVisible("agentChat", false);
  });

  it("offers concise creation and direct subtitle navigation", () => {
    const onOpenSubtitles = vi.fn();
    render(<AIGenTab onOpenSubtitles={onOpenSubtitles} />);

    expect(screen.getByText("开始视频创作")).toBeInTheDocument();
    expect(screen.queryByText("AI 电影工作台")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "项目字幕" }));

    expect(onOpenSubtitles).toHaveBeenCalledOnce();
  });

  it("opens the AI Studio from video and voice creation actions", () => {
    render(<AIGenTab onOpenSubtitles={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "开始视频创作" }));
    expect(useUIStore.getState().chatMode).toBe("studio");
    expect(useUIStore.getState().panels.agentChat.visible).toBe(true);

    useUIStore.getState().setPanelVisible("agentChat", false);
    useUIStore.getState().setChatMode("edit");
    fireEvent.click(screen.getByRole("button", { name: "数字人/配音" }));

    expect(useUIStore.getState().chatMode).toBe("studio");
    expect(useUIStore.getState().panels.agentChat.visible).toBe(true);
  });
});
