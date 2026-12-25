import "../../test/install-local-storage-mock";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { useUIStore } from "../../stores/ui-store";

vi.mock("../editor/EditorBootstrapGate", () => ({
  EditorBootstrapGate: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../pages/EditPage", () => ({
  EditPage: () => <div data-testid="edit-page" />,
}));
vi.mock("../pages/MotionPage", () => ({
  MotionPage: () => <div data-testid="motion-page" />,
}));
import { Workspace } from "./Workspace";

describe("Workspace", () => {
  beforeEach(() => {
    useUIStore.setState({ desktopPage: "edit" });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("renders the video editor workspace with the workspace switcher", async () => {
    render(<Workspace />);
    expect(screen.getByTestId("desktop-workspace")).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Desktop workspaces" })).toBeTruthy();
    expect(await screen.findByTestId("edit-page")).toBeTruthy();
  });

  it("renders Motion Creator when the motion workspace is active", async () => {
    useUIStore.setState({ desktopPage: "motion" });
    render(<Workspace />);
    expect(await screen.findByTestId("motion-page")).toBeTruthy();
    expect(screen.queryByTestId("edit-page")).toBeNull();
  });

  it("switches between video editing and motion creation", async () => {
    render(<Workspace />);
    expect(await screen.findByTestId("edit-page")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Motion Creation" }));
    expect(useUIStore.getState().desktopPage).toBe("motion");
    expect(await screen.findByTestId("motion-page")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Video Editing" }));
    expect(useUIStore.getState().desktopPage).toBe("edit");
    expect(await screen.findByTestId("edit-page")).toBeTruthy();
  });
});
