import { Logo } from "./Logo";
import { Menubar } from "./Menubar";
import type { View, ProjectState } from "../App";

export function TopBar({ project, view, onHome }: { project: ProjectState; view: View; onHome: () => void }) {
  return (
    <header className="lg-glass flex h-10 items-center gap-3 border-b px-4 text-xs text-[rgb(var(--t-secondary))]">
      <button type="button" onClick={onHome} className="lg-btn lg-btn--ghost lg-btn--xs">
        <Logo size={16} className="text-zinc-300" />
        <span className="text-[rgb(var(--t-tertiary))]">Studio</span>
      </button>
      {view !== "hub" && <span className="text-[rgb(var(--t-disabled))]">›</span>}
      {view !== "hub" && <span>{project.name}</span>}
      <div className="ml-auto flex items-center gap-2">
        <Menubar view={view} />
      </div>
    </header>
  );
}
