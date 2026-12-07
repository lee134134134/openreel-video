import { Icon, type IconName } from "../icons";
import { RecentProjects } from "./RecentProjects";
import { PresetGallery } from "./PresetGallery";

export interface HubCommands {
  newEffect(): void;
  newFilter(): void;
  newTemplate(): void;
  openPreset(id: string): void;
  openRecent(id: string): void;
  openTutorials(): void;
}

export function Hub({ commands }: { commands: HubCommands }) {
  return (
    <div className="lg-ambient h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-8 py-10">
        <h1 className="lg-display mb-6 text-2xl text-[rgb(var(--t-primary))]">Studio</h1>

        <section className="mb-10">
          <h2 className="mb-3 text-[11px] font-medium uppercase tracking-[0.08em] text-[rgb(var(--t-tertiary))]">Start something new</h2>
          <div className="grid grid-cols-3 gap-3">
            <Tile icon="sparkle" title="Effect" description="Subject-aware VFX" onClick={commands.newEffect} />
            <Tile icon="palette" title="Filter" description="Color & stylize" onClick={commands.newFilter} />
            <Tile icon="layers" title="Template" description="Multi-clip recipe" onClick={commands.newTemplate} />
          </div>
        </section>

        <section className="mb-10">
          <h2 className="mb-3 text-[11px] font-medium uppercase tracking-[0.08em] text-[rgb(var(--t-tertiary))]">Continue your work</h2>
          <RecentProjects onOpen={commands.openRecent} onNew={commands.newEffect} />
        </section>

        <section className="mb-10">
          <h2 className="mb-3 text-[11px] font-medium uppercase tracking-[0.08em] text-[rgb(var(--t-tertiary))]">Start from a preset</h2>
          <PresetGallery onOpen={commands.openPreset} />
        </section>

        <footer className="mt-12 flex justify-center gap-6 text-xs text-zinc-600">
          <button type="button" onClick={commands.openTutorials} className="transition-colors hover:text-[rgb(var(--t-primary))]">Tutorials</button>
          <span>·</span>
          <span>Docs</span>
          <span>·</span>
          <span>Marketplace (coming soon)</span>
        </footer>
      </div>
    </div>
  );
}

function Tile({ icon, title, description, onClick }: { icon: IconName; title: string; description: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="lg-glass flex flex-col items-start gap-3 rounded-2xl p-5 text-left transition-transform duration-200 hover:-translate-y-0.5"
    >
      <Icon name={icon} size={24} className="text-[rgb(var(--accent))]" />
      <div>
        <div className="text-sm font-semibold text-[rgb(var(--t-primary))]">{title}</div>
        <div className="text-xs text-[rgb(var(--t-tertiary))]">{description}</div>
      </div>
    </button>
  );
}
