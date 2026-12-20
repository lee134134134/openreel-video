import type { JSX } from "react";
import type React from "react";
import { WindowControls } from "./WindowControls";
import { OpenReelMark } from "../brand/OpenReelMark";

export function DesktopTitleBar({ platform, children }: { platform: string; children?: React.ReactNode }): JSX.Element {
  const isMac = platform === "darwin";
  return (
    <header
      className="openreel-titlebar relative z-40 flex h-12 shrink-0 items-center justify-between text-fg"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      <div
        className="openreel-titlebar__brand flex min-w-0 items-center gap-2.5"
        style={{ paddingLeft: isMac ? 84 : 16 }}
      >
        <OpenReelMark size={17} className="text-accent" />
        <span className="truncate text-[13px] font-semibold tracking-tight text-fg">
          RunReel Video
        </span>
      </div>
      <div
        className="flex items-center gap-1 pr-1"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        {children}
      </div>
      <WindowControls platform={platform} />
    </header>
  );
}
