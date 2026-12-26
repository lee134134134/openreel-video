import { useCallback, useEffect, useState } from "react";
import type { Project } from "@openreel/core";
import { parseProjectDocument } from "@openreel/core/storage/project-document";
import { apiRequest } from "../../../services/server-ai/api";
import { useProjectStore } from "../../../stores/project-store";

export interface ProjectVersionEntry {
  id: string;
  projectId: string;
  version: number;
  source: string;
  createdAt: string;
  title: string;
}

interface ProjectVersionRow {
  id: string;
  title: string;
  data: string;
  error?: string;
}

const sourceLabel: Record<string, string> = {
  user: "手动保存",
  agent: "AI 编辑",
  import: "导入",
  restore: "恢复",
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** Server-side project version history: list snapshots and restore one into the editor. */
export function ProjectVersionPanel({ projectId }: { projectId?: string }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<ProjectVersionEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      setError("");
      const rows = await apiRequest<ProjectVersionEntry[]>(`/projects/${encodeURIComponent(projectId)}/versions`);
      setVersions(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法加载版本历史");
    }
  }, [projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const restore = useCallback(async (version: number) => {
    if (!projectId) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const row = await apiRequest<ProjectVersionRow>(
        `/projects/${encodeURIComponent(projectId)}/versions/${version}/restore`,
        { method: "POST" },
      );
      if (!row || row.error || typeof row.data !== "string") throw new Error("该版本不存在");
      const validation = parseProjectDocument(row.data);
      if (!validation.valid || !validation.document) {
        throw new Error(validation.errors[0] ?? "版本快照校验失败");
      }
      useProjectStore.getState().loadProject(validation.document.project as unknown as Project);
      setNotice(`已恢复 v${version}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复版本失败");
    } finally {
      setBusy(false);
    }
  }, [projectId, load]);

  return (
    <div className="border-b border-border px-3 py-2 text-xs">
      <button
        type="button"
        className="flex w-full items-center justify-between text-fg-2"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span>服务器版本历史{versions.length > 0 ? `（${versions.length}）` : ""}</span>
        <span className="text-[10px] text-fg-3">{open ? "收起" : "展开"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {!projectId && <p className="text-[10px] text-fg-3">项目未保存到服务器</p>}
          {error && <p role="alert" className="text-[10px] text-red-400">{error}</p>}
          {notice && <p role="status" className="text-[10px] text-green-400">{notice}</p>}
          {projectId && versions.length === 0 && !error && (
            <p className="text-[10px] text-fg-3">暂无服务器版本</p>
          )}
          {versions.map((entry) => (
            <div key={entry.id} className="flex items-center justify-between gap-2 rounded border border-border px-2 py-1">
              <div className="min-w-0">
                <div className="truncate text-fg-2">
                  v{entry.version} · {sourceLabel[entry.source] ?? entry.source}
                </div>
                <div className="truncate text-[10px] text-fg-3">{formatTime(entry.createdAt)}</div>
              </div>
              <button
                type="button"
                className="shrink-0 rounded border border-border px-2 py-0.5 text-[10px] text-fg-2 disabled:opacity-40"
                disabled={busy}
                aria-label={`恢复版本 v${entry.version}`}
                onClick={() => void restore(entry.version)}
              >
                恢复
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default ProjectVersionPanel;
