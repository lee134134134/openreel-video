import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DigitalHumanStudioPanel } from "./DigitalHumanStudioPanel";

vi.mock("./PptStudioPanel", () => ({ PptStudioPanel: () => <div data-testid="ppt-human" /> }));
vi.mock("./LiveStudioPanel", () => ({ LiveStudioPanel: () => <div data-testid="live-human" /> }));
vi.mock("../inspector/AvatarPresenterPanel", () => ({ AvatarPresenterPanel: () => <div data-testid="avatar-human" /> }));

describe("DigitalHumanStudioPanel", () => {
  afterEach(() => cleanup());

  it("defaults to PPT digital human and switches between all three modes", () => {
    render(<DigitalHumanStudioPanel />);
    expect(screen.getByTestId("ppt-human")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "数字人成片" }));
    expect(screen.getByTestId("live-human")).toBeTruthy();
    expect(screen.queryByTestId("ppt-human")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "真人出镜" }));
    expect(screen.getByTestId("avatar-human")).toBeTruthy();
  });
});
