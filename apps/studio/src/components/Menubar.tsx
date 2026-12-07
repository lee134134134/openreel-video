import { useState } from "react";
import { useCommands } from "../commands";
import { cn } from "../lib/cn";
import type { View } from "../App";

interface Item {
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  sep?: boolean;
}

function MenuItem({ item, close }: { item: Item; close: () => void }) {
  if (item.sep) return <div className="my-1 h-px bg-[rgb(var(--b-default))]" />;
  return (
    <button
      disabled={item.disabled}
      onClick={() => { item.onClick?.(); close(); }}
      className="flex w-full items-center justify-between gap-6 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[rgb(var(--t-secondary))] transition-colors hover:bg-[rgba(255,255,255,0.08)] hover:text-[rgb(var(--t-primary))] disabled:opacity-35 disabled:hover:bg-transparent"
    >
      <span>{item.label}</span>
      {item.shortcut && <span className="font-mono text-[9px] text-zinc-500">{item.shortcut}</span>}
    </button>
  );
}

export function Menubar({ view }: { view: View }) {
  const cmd = useCommands();
  const [open, setOpen] = useState<string | null>(null);
  const close = () => setOpen(null);

  const menus: Record<string, Item[]> = {
    File: [
      { label: "New Effect", shortcut: "⌘N", onClick: cmd.newEffect },
      { label: "New Filter", shortcut: "⌘⇧N", onClick: cmd.newFilter },
      { label: "New Template", onClick: cmd.newTemplate },
      { label: "", sep: true },
      { label: "Back to hub", onClick: cmd.goHome },
    ],
    ...(view !== "hub" ? {
      Help: [
        { label: "Tutorials — start learning", onClick: cmd.openTutorials },
        { label: "Keyboard: ⌘Z undo · ⌘S save", disabled: true },
      ],
    } : {
      Help: [
        { label: "Tutorials — start learning", onClick: cmd.openTutorials },
      ],
    }),
  };

  return (
    <div className="relative flex">
      {Object.keys(menus).map((name) => (
        <div key={name} className="relative">
          <button
            onClick={() => setOpen((o) => (o === name ? null : name))}
            onMouseEnter={() => setOpen((o) => (o ? name : o))}
            className={cn("rounded-full px-2.5 py-1 text-[11px] text-[rgb(var(--t-secondary))] transition-colors hover:bg-[rgba(255,255,255,0.08)] hover:text-[rgb(var(--t-primary))]", open === name && "bg-[rgba(255,255,255,0.12)] text-[rgb(var(--t-primary))]")}
          >
            {name}
          </button>
          {open === name && (
            <div className="lg-menu absolute left-0 top-[26px] z-50 min-w-[200px] p-1.5">
              {menus[name].map((item, i) => <MenuItem key={i} item={item} close={close} />)}
            </div>
          )}
        </div>
      ))}
      {open && <div className="fixed inset-0 z-40" onClick={close} />}
    </div>
  );
}
