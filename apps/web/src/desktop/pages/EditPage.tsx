import type { JSX } from "react";
import type React from "react";
import { lazy, Suspense } from "react";
import { ToolcraftText as Text } from "@openreel/ui";

import { AssetsPanel } from "../../components/editor/AssetsPanel";
import { InspectorPanel } from "../../components/editor/InspectorPanel";
import { PanelErrorBoundary } from "../../components/ErrorBoundary";
import { Icon } from "@/icons/Icon";
import { useUIStore } from "../../stores/ui-store";
import { useResizable } from "../editor/useResizable";

const Preview = lazy(() =>
  import("../../components/editor/Preview").then((m) => ({ default: m.Preview })),
);
const Timeline = lazy(() =>
  import("../../components/editor/Timeline").then((m) => ({ default: m.Timeline })),
);
const ChatPanel = lazy(() =>
  import("../../components/editor/chat/ChatPanel").then((m) => ({
    default: m.ChatPanel,
  })),
);

function PanelLoading(): JSX.Element {
  return (
    <div className="grid h-full place-items-center">
      <Text type="supporting" color="secondary" className="text-xs">
        Loading…
      </Text>
    </div>
  );
}

function DockRegion({
  label,
  name,
  area,
  icon,
  className,
  children,
}: {
  label: string;
  name: string;
  area: string;
  icon: string;
  className?: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div
      className={`lg-glass relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[18px] border border-border ${className ?? ""}`}
      style={{ gridArea: area }}
    >
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/70 px-3 text-fg-2">
        <Icon name={icon} size={12} className="text-fg-muted" />
        <Text type="supporting" color="secondary" weight="semibold" className="text-[11px] tracking-tight">
          {label}
        </Text>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <PanelErrorBoundary name={name}>{children}</PanelErrorBoundary>
      </div>
    </div>
  );
}

function ColumnHandle({
  edge,
  onPointerDown,
}: {
  edge: "left" | "right";
  onPointerDown(e: React.PointerEvent): void;
}): JSX.Element {
  const position = edge === "left" ? "left-0" : "right-0";
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onPointerDown={onPointerDown}
      className={`absolute top-0 ${position} z-10 h-full w-1.5 cursor-col-resize bg-transparent transition-colors hover:bg-accent/30`}
    />
  );
}

function RowHandle({
  onPointerDown,
}: {
  onPointerDown(e: React.PointerEvent): void;
}): JSX.Element {
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      onPointerDown={onPointerDown}
      className="absolute left-0 top-0 z-10 h-1.5 w-full cursor-row-resize bg-transparent transition-colors hover:bg-accent/30"
    />
  );
}

export function EditPage(): JSX.Element {
  const chatVisible = useUIStore(
    (state) => state.panels.agentChat?.visible ?? false,
  );
  const setPanelVisible = useUIStore((state) => state.setPanelVisible);
  const mediaW = useResizable({
    initial: 320,
    min: 220,
    max: 520,
    axis: "x",
    direction: 1,
    storageKey: "openreel-desktop-media-w",
  });
  const inspectorW = useResizable({
    initial: 340,
    min: 260,
    max: 560,
    axis: "x",
    direction: -1,
    storageKey: "openreel-desktop-inspector-w",
  });
  const chatW = useResizable({
    initial: 380,
    min: 320,
    max: 560,
    axis: "x",
    direction: -1,
    storageKey: "openreel-desktop-chat-w",
  });
  const timelineH = useResizable({
    initial: 320,
    min: 160,
    max: 640,
    axis: "y",
    direction: -1,
    storageKey: "openreel-desktop-timeline-h",
  });

  const gridStyle: React.CSSProperties = chatVisible
    ? {
        gridTemplateColumns: `${mediaW.value}px 1fr ${inspectorW.value}px ${chatW.value}px`,
        gridTemplateRows: `1fr ${timelineH.value}px`,
        gridTemplateAreas:
          "'media stage inspector chat' 'timeline timeline timeline timeline'",
      }
    : {
        gridTemplateColumns: `${mediaW.value}px 1fr ${inspectorW.value}px`,
        gridTemplateRows: `1fr ${timelineH.value}px`,
        gridTemplateAreas:
          "'media stage inspector' 'timeline timeline timeline'",
      };

  return (
    <div
      className="lg-ambient grid h-full min-h-0 w-full gap-2 overflow-hidden bg-bg p-2"
      style={gridStyle}
      data-testid="desktop-edit-page"
    >
      <DockRegion label="媒体" name="Media" area="media" icon="photo.on.rectangle">
        <AssetsPanel />
        <ColumnHandle edge="right" onPointerDown={mediaW.onHandlePointerDown} />
      </DockRegion>

      <DockRegion label="预览" name="Viewer" area="stage" icon="play.fill">
        <Suspense fallback={<PanelLoading />}>
          <Preview />
        </Suspense>
      </DockRegion>

      <DockRegion label="检查器" name="Inspector" area="inspector" icon="slider.horizontal.3">
        <InspectorPanel />
        <ColumnHandle edge="left" onPointerDown={inspectorW.onHandlePointerDown} />
      </DockRegion>

      {chatVisible ? (
        <div
          className="lg-glass relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[18px] border border-border"
          style={{ gridArea: "chat" }}
        >
          <PanelErrorBoundary name="AI 编辑器">
            <Suspense fallback={<PanelLoading />}>
              <ChatPanel
                onClose={() => setPanelVisible("agentChat", false)}
              />
            </Suspense>
          </PanelErrorBoundary>
          <ColumnHandle edge="left" onPointerDown={chatW.onHandlePointerDown} />
        </div>
      ) : null}

      <DockRegion label="时间线" name="Timeline" area="timeline" icon="rectangle.split.3x1">
        <Suspense fallback={<PanelLoading />}>
          <Timeline />
        </Suspense>
        <RowHandle onPointerDown={timelineH.onHandlePointerDown} />
      </DockRegion>
    </div>
  );
}

export default EditPage;
