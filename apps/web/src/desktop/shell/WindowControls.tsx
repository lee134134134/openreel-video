import type { JSX } from "react";
import type React from "react";
import { ToolcraftIconButton as IconButton } from "@openreel/ui";
import { Icon } from "@/icons/Icon";

export function WindowControls({ platform }: { platform: string }): JSX.Element | null {
  if (platform === "darwin") return null;
  const api = typeof window !== "undefined" ? window.openreel?.win : undefined;
  if (!api) return null;
  return (
    <div className="flex items-center" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
      <IconButton
        label="最小化"
        icon={<Icon name="minus" size={14} />}
        variant="ghost"
        size="lg"
        className="grid h-12 w-12 place-items-center rounded-none text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        onClick={() => void api.minimize()}
      />
      <IconButton
        label="最大化"
        icon={<Icon name="square.on.square" size={13} />}
        variant="ghost"
        size="lg"
        className="grid h-12 w-12 place-items-center rounded-none text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        onClick={() => void api.toggleMaximize()}
      />
      <IconButton
        label="关闭"
        icon={<Icon name="xmark" size={14} />}
        variant="ghost"
        size="lg"
        className="grid h-12 w-12 place-items-center rounded-none text-fg-2 transition-colors hover:bg-[#ff3b30] hover:text-white"
        onClick={() => void api.close()}
      />
    </div>
  );
}
