import type { JSX } from "react";
import { useState, useEffect, useCallback } from "react";
import { ToolcraftCard as Card } from "@openreel/ui";
import { ToolcraftHeading as Heading } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { ArrowRight, Smartphone, Monitor, Square, Film } from "@/icons/lucide-compat";

import { OpenReelMark } from "../brand/OpenReelMark";
import { Icon } from "@/icons/Icon";
import {
  DESKTOP_FORMATS,
  startNewProject,
  listRecentProjects,
  openRecentProject,
  type NewProjectFormat,
  type RecentEntry,
} from "./desktop-project-actions";
import { useUIStore } from "../../stores/ui-store";

const FORMAT_ICONS: Record<string, React.ElementType> = {
  vertical: Smartphone,
  horizontal: Monitor,
  square: Square,
};

function formatDimensions(format: NewProjectFormat): string {
  return `${format.width} × ${format.height} · ${format.frameRate}fps`;
}

function formatSavedAt(savedAt: number): string {
  const date = new Date(savedAt);
  const diffDays = Math.floor((Date.now() - savedAt) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays} days ago`;
  return date.toLocaleDateString();
}

export function DesktopStartScreen(): JSX.Element {
  const [recents, setRecents] = useState<RecentEntry[]>([]);
  const [loadingRecents, setLoadingRecents] = useState<boolean>(true);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const setDesktopPage = useUIStore((state) => state.setDesktopPage);

  useEffect(() => {
    let active = true;
    listRecentProjects()
      .then((entries) => {
        if (active) setRecents(entries);
      })
      .catch(() => {
        if (active) setRecents([]);
      })
      .finally(() => {
        if (active) setLoadingRecents(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleOpenRecent = useCallback(async (saveId: string) => {
    setOpeningId(saveId);
    try {
      setDesktopPage("edit");
      await openRecentProject(saveId);
    } finally {
      setOpeningId(null);
    }
  }, [setDesktopPage]);

  const handleStartProject = useCallback((format: NewProjectFormat) => {
    setDesktopPage("edit");
    startNewProject(format);
  }, [setDesktopPage]);

  const formatModeLabel = "视频编辑器";

  return (
    <div className="lg-ambient h-full overflow-y-auto bg-bg text-fg">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-12 px-8 py-16">
        <section>
          <div className="flex flex-col items-start">
            <div className="mb-6 flex items-center gap-3">
              <OpenReelMark size={30} className="text-accent" />
              <span className="text-[13px] font-semibold tracking-tight text-fg-2">
                RunReel Video
              </span>
            </div>
            <Heading level={1} className="lg-display text-[40px] leading-[1.05] text-fg">
              新建项目
            </Heading>
            <Text type="supporting" display="block" className="mt-3 max-w-md text-[15px] leading-relaxed text-fg-3">
              选择一种画布格式开始创作，之后可以随时修改。
            </Text>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
            {DESKTOP_FORMATS.map((format, index) => {
              const FormatIcon = FORMAT_ICONS[format.id] ?? Film;
              return (
                <button
                  key={format.id}
                  type="button"
                  aria-label={`${format.label} ${formatModeLabel}`}
                  onClick={() => handleStartProject(format)}
                  className="lg-card group flex min-h-[180px] flex-col items-start p-5 text-left"
                  style={{ animationDelay: `${index * 40}ms` }}
                >
                  <div className="flex w-full items-start justify-between">
                    <span className="flex h-11 w-11 items-center justify-center rounded-[14px] bg-accent-soft text-accent transition-transform duration-300 group-hover:scale-105 group-active:scale-95">
                      <FormatIcon size={22} aria-hidden />
                    </span>
                    <Icon
                      name="plus.square"
                      size={15}
                      ariaHidden
                      className="mt-1 text-fg-muted transition-colors group-hover:text-accent"
                    />
                  </div>
                  <Text type="large" weight="bold" display="block" className="mt-4 text-[16px] tracking-tight">
                    {format.label}
                  </Text>
                  <Text type="code" color="secondary" display="block" className="mt-1 text-[11px] text-fg-muted">
                    {formatDimensions(format)}
                  </Text>
                  <span className="mt-auto inline-flex items-center gap-1 pt-4 text-[12px] font-semibold text-accent">
                    开始创作
                    <ArrowRight
                      size={13}
                      aria-hidden
                      className="transition-transform duration-300 group-hover:translate-x-1"
                    />
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section>
          <div className="mb-3 flex items-baseline justify-between">
            <Heading level={2} color="secondary" className="text-[20px] tracking-tight">
              最近项目
            </Heading>
          </div>
          <Card className="lg-glass overflow-hidden rounded-[22px] border-0" padding={0}>
            {loadingRecents ? (
              <Text type="supporting" display="block" className="px-5 py-7 text-[13px] text-fg-3">
                正在加载最近项目…
              </Text>
            ) : recents.length === 0 ? (
              <Text type="supporting" display="block" className="px-5 py-7 text-[13px] text-fg-3">
                还没有最近项目。可在上方新建项目。
              </Text>
            ) : (
              <ul className="divide-y divide-border">
                {recents.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      aria-label={`打开 ${entry.name}`}
                      disabled={openingId === entry.id}
                      onClick={() => handleOpenRecent(entry.id)}
                      className="group flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
                    >
                      <Icon name="clock" size={14} ariaHidden className="text-fg-muted" />
                      <span className="flex h-10 w-10 items-center justify-center rounded-[12px] bg-bg-2 text-fg-3 transition-colors group-hover:text-accent">
                        <Film size={17} aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <Text type="body" weight="bold" display="block" maxLines={1} className="text-[13px]">
                          {entry.name}
                        </Text>
                        <Text type="supporting" display="block" className="mt-0.5 text-[11px] text-fg-3">
                          {formatSavedAt(entry.savedAt)}
                        </Text>
                      </span>
                      <ArrowRight
                        size={14}
                        aria-hidden
                        className="mr-1 text-fg-muted opacity-0 transition-all duration-200 group-hover:translate-x-0.5 group-hover:opacity-100"
                      />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>
      </div>
    </div>
  );
}
