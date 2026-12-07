import type { JSX } from "react";

export type WorkspaceMode = "video" | "motion";

const MODES: Array<{
  id: WorkspaceMode;
  label: string;
}> = [
  { id: "video", label: "Video Editor" },
  { id: "motion", label: "Motion Design" },
];

export function WorkspaceModeTabs({
  activeMode,
  onSelectMode,
  ariaLabel = "Editor workspaces",
  className = "",
  accessibleLabels,
}: {
  activeMode: WorkspaceMode;
  onSelectMode: (mode: WorkspaceMode) => void;
  ariaLabel?: string;
  className?: string;
  accessibleLabels?: Partial<Record<WorkspaceMode, string>>;
}): JSX.Element {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`lg-segmented ${className}`}
    >
      {MODES.map((mode) => {
        const isActive = activeMode === mode.id;
        return (
          <button
            key={mode.id}
            type="button"
            role="tab"
            aria-label={accessibleLabels?.[mode.id]}
            aria-selected={isActive}
            onClick={() => onSelectMode(mode.id)}
            data-state={isActive ? "on" : "off"}
            className="px-4 py-[7px] text-[13px]"
          >
            {mode.label}
          </button>
        );
      })}
    </div>
  );
}
