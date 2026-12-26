import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { validateProjectDocument } from "@openreel/core/storage/project-document";
import { useProjectStore } from "../../../stores/project-store";
import { toServerProjectDocument } from "../../../services/agent/editing-session";
import { ProjectVersionPanel } from "./ProjectVersionPanel";

describe("ProjectVersionPanel", () => {
  beforeEach(() => {
    useProjectStore.getState().createNewProject("Current");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("produces a strict-valid project document for server saves", () => {
    const project = useProjectStore.getState().getFullProject();
    const doc = toServerProjectDocument({ ...project, name: "Restored" });
    const validation = validateProjectDocument(doc);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it("lists server versions and restores one into the editor", async () => {
    const current = useProjectStore.getState().getFullProject();
    const doc = toServerProjectDocument({ ...current, name: "Restored" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/versions") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify([
          { id: "v2", projectId: current.id, version: 2, source: "agent", createdAt: "2026-01-01T00:00:00.000Z", title: "Restored" },
        ]), { status: 200 });
      }
      if (url.includes("/versions/2/restore") && init?.method === "POST") {
        return new Response(JSON.stringify({
          id: current.id,
          title: "Restored",
          data: JSON.stringify(doc),
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }), { status: 200 });
      }
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ProjectVersionPanel projectId={current.id} />);
    fireEvent.click(screen.getByRole("button", { name: /服务器版本历史/ }));
    expect(await screen.findByText(/v2 · AI 编辑/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "恢复版本 v2" }));
    await waitFor(() => expect(useProjectStore.getState().project.name).toBe("Restored"));
    expect(await screen.findByText("已恢复 v2")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
  });
});
