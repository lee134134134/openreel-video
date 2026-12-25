import "../test/install-local-storage-mock";
import { describe, it, expect, beforeEach } from "vitest";
import { useUIStore } from "./ui-store";

describe("ui-store inspectorActiveTab", () => {
  beforeEach(() => {
    useUIStore.setState({ inspectorActiveTab: "transform" });
  });

  it("defaults to transform", () => {
    expect(useUIStore.getState().inspectorActiveTab).toBe("transform");
  });

  it("setInspectorActiveTab updates the value", () => {
    useUIStore.getState().setInspectorActiveTab("color");
    expect(useUIStore.getState().inspectorActiveTab).toBe("color");
  });
});

describe("ui-store desktop page", () => {
  beforeEach(() => {
    useUIStore.setState({ desktopPage: "edit" });
  });

  it("keeps Motion Creator as an active desktop workspace", () => {
    useUIStore.getState().setDesktopPage("motion");
    expect(useUIStore.getState().desktopPage).toBe("motion");
  });
});
