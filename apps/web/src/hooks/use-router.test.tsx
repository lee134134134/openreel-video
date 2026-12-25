import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useRouter } from "./use-router";

afterEach(() => {
  window.location.hash = "";
});

describe("useRouter", () => {
  it("opens Motion Creator links with the composition id preserved", () => {
    window.location.hash = "#/motion?compositionId=comp-1";

    const { result } = renderHook(() => useRouter());

    expect(result.current.route).toBe("motion");
    expect(result.current.params.compositionId).toBe("comp-1");
  });

  it("navigates to the Motion Creator route", () => {
    const { result } = renderHook(() => useRouter());

    act(() => result.current.navigate("motion", { compositionId: "comp-1" }));

    expect(window.location.hash).toBe("#/motion?compositionId=comp-1");
  });
});
