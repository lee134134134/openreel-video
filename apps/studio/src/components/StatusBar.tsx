import type { View } from "../App";

export function StatusBar({ view }: { view: View }) {
  return (
    <footer className="lg-glass-thin flex h-[22px] items-center gap-3 border-t px-4 text-[10px] text-[rgb(var(--t-tertiary))]">
      {view === "hub" ? (
        <span>Ready</span>
      ) : (
        <>
          <span>● Saved</span>
          <span className="ml-auto">— ms/frame</span>
        </>
      )}
    </footer>
  );
}
