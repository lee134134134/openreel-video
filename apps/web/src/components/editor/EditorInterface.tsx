import "./ai-workspace.css";
import React, { useEffect, useState, useRef, useCallback } from "react";
import { ToolcraftText as Text, ToolcraftButton as Button } from "@openreel/ui";

import { Toolbar } from "./Toolbar";
import { EditorActionRail } from "./EditorActionRail";
import { AssetsPanel } from "./AssetsPanel";
import { Preview } from "./Preview";
import { InspectorPanel } from "./InspectorPanel";
import { Timeline } from "./Timeline";
import { KeyframeEditorPanel } from "./KeyframeEditorPanel";
import { AudioMixer } from "../audio-mixer";
import { KeyboardShortcutsOverlay } from "./KeyboardShortcutsOverlay";
import { PanelErrorBoundary } from "../ErrorBoundary";
import { SpotlightTour, MoGraphTour } from "./tour";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import { useKeyboardShortcuts } from "../../hooks/useKeyboardShortcuts";
import { useEditorInitialization } from "../../hooks/useEditorInitialization";
import { useCompactEditor } from "../../hooks/useCompactEditor";
import "./editor-responsive.css";

const ChatPanel = React.lazy(() =>
  import("./chat/ChatPanel").then((module) => ({ default: module.ChatPanel })),
);

// Timeline area (bottom band) is sized as a vh fraction so the
// top workspace (media | stage | inspector) gets the rest. The grid
// from the mockup is `1fr var(--tl-height)` rows — by default
// timeline is 58vh which leaves the top row with ~38–42vh of stage.
const DEFAULT_TIMELINE_VH = 42;
const MIN_TIMELINE_VH = 22;
const MAX_TIMELINE_VH = 70;
// Compact mode: timeline takes most of the height, leaving a small preview.
const COMPACT_TIMELINE_VH = 80;

const DEFAULT_MEDIA_W = 460;
const MIN_MEDIA_W = 320;
const MAX_MEDIA_W = 640;

const DEFAULT_INSPECTOR_W = 360;
const MIN_INSPECTOR_W = 280;
const MAX_INSPECTOR_W = 560;

const DEFAULT_CHAT_W = 380;
const MIN_CHAT_W = 320;
const MAX_CHAT_W = 560;

const MIN_STAGE_W = 380;
const RESIZE_HANDLE = 10;

type ResizeTarget = "timeline" | "media" | "inspector" | "chat";
type WorkspaceMode = "edit" | "create" | "review";

const EDITOR_LAYOUT_STORAGE_KEY = "runreel.editor-layout.v1";

const clamp = (value: number, min: number, max: number): number => {
  return Math.min(Math.max(value, min), Math.max(min, max));
};

function readEditorLayout(): { mediaWidth: number; inspectorWidth: number; chatWidth: number; timelineVh: number } {
  const narrow = typeof window !== "undefined" && window.innerWidth < 1600;
  const defaults = {
    mediaWidth: narrow ? MIN_MEDIA_W : DEFAULT_MEDIA_W,
    inspectorWidth: narrow ? MIN_INSPECTOR_W : DEFAULT_INSPECTOR_W,
    chatWidth: DEFAULT_CHAT_W,
    timelineVh: DEFAULT_TIMELINE_VH,
  };
  try {
    const saved = JSON.parse(window.localStorage.getItem(EDITOR_LAYOUT_STORAGE_KEY) ?? "null");
    if (!saved || typeof saved !== "object") return defaults;
    return {
      mediaWidth: clamp(Number(saved.mediaWidth) || defaults.mediaWidth, MIN_MEDIA_W, MAX_MEDIA_W),
      inspectorWidth: clamp(Number(saved.inspectorWidth) || defaults.inspectorWidth, MIN_INSPECTOR_W, MAX_INSPECTOR_W),
      chatWidth: clamp(Number(saved.chatWidth) || defaults.chatWidth, MIN_CHAT_W, MAX_CHAT_W),
      timelineVh: clamp(Number(saved.timelineVh) || defaults.timelineVh, MIN_TIMELINE_VH, MAX_TIMELINE_VH),
    };
  } catch {
    return defaults;
  }
}

/**
 * Auto-save initialization hook
 */
const useAutoSave = () => {
  const initializeAutoSave = useProjectStore((state) => state.initializeAutoSave);

  useEffect(() => {
    initializeAutoSave().catch(console.error);
  }, [initializeAutoSave]);
};

/**
 * Main Editor Interface — v2 cinematic layout.
 *
 * Grid (per mockup):
 *
 *   ┌─────────────── topbar ───────────────┐
 *   │                                      │
 *   │  media │   stage   │   inspector     │  ← top row (auto-fit)
 *   │   460  │   1fr     │      360        │
 *   ├──────────────────────────────────────┤
 *   │             timeline                 │  ← `tl-height` (vh)
 *   └──────────────────────────────────────┘
 *
 * Column widths and timeline height are user-resizable via the
 * dividers between panels. Values are persisted to CSS custom
 * properties on the root grid so panels can pick them up.
 */
export const EditorInterface: React.FC = () => {
  const compact = useCompactEditor();
  const [compactPanel, setCompactPanel] = useState<"timeline" | "media" | "inspector" | "chat">("timeline");
  const [hasOpenedChat, setHasOpenedChat] = useState(false);
  const { initialized, initializing, initError, initStatus, retry } =
    useEditorInitialization();

  const { showShortcutsOverlay, setShowShortcutsOverlay } =
    useKeyboardShortcuts();
  useAutoSave();

  const keyframeEditorOpen = useUIStore((state) => state.keyframeEditorOpen);
  const setKeyframeEditorOpen = useUIStore((state) => state.setKeyframeEditorOpen);
  const selectedItems = useUIStore((state) => state.selectedItems);
  const panels = useUIStore((state) => state.panels);
  const setPanelVisible = useUIStore((state) => state.setPanelVisible);
  const chatVisible = panels.agentChat?.visible ?? false;
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(() => chatVisible ? "create" : "edit");
  const timelineMaximized = useUIStore((state) => state.timelineMaximized);
  const tracks = useProjectStore((state) => state.project.timeline.tracks);
  const updateClipKeyframes = useProjectStore((state) => state.updateClipKeyframes);

  const [selectedKeyframeIds, setSelectedKeyframeIds] = React.useState<string[]>([]);
  const [copiedKeyframes, setCopiedKeyframes] = React.useState<
    import("@openreel/core").Keyframe[]
  >([]);

  const selectedClip = React.useMemo(() => {
    const selectedIds = selectedItems.filter((item) => item.type === "clip").map((item) => item.id);
    if (selectedIds.length === 0) return null;
    const clipId = selectedIds[0];
    for (const track of tracks) {
      const clip = track.clips.find((c) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }, [selectedItems, tracks]);

  const handleUpdateKeyframe = React.useCallback(
    (
      keyframeId: string,
      updates: Partial<import("@openreel/core").Keyframe>,
    ) => {
      if (!selectedClip?.keyframes) return;
      const keyframes = selectedClip.keyframes.map((kf) =>
        kf.id === keyframeId ? { ...kf, ...updates } : kf,
      );
      updateClipKeyframes(selectedClip.id, keyframes);
    },
    [selectedClip, updateClipKeyframes],
  );

  const handleDeleteKeyframe = React.useCallback(
    (keyframeId: string) => {
      if (!selectedClip?.keyframes) return;
      const keyframes = selectedClip.keyframes.filter(
        (kf) => kf.id !== keyframeId,
      );
      updateClipKeyframes(selectedClip.id, keyframes);
      setSelectedKeyframeIds((prev) => prev.filter((id) => id !== keyframeId));
    },
    [selectedClip, updateClipKeyframes],
  );

  const handleCopyKeyframes = React.useCallback(
    (keyframeIds: string[]) => {
      if (!selectedClip?.keyframes) return;
      const toCopy = selectedClip.keyframes.filter((kf) =>
        keyframeIds.includes(kf.id),
      );
      setCopiedKeyframes(toCopy);
    },
    [selectedClip],
  );

  const handlePasteKeyframes = React.useCallback(
    (clipId: string, time: number) => {
      const targetClip = tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === clipId);
      if (!targetClip) return;
      const newKeyframes = copiedKeyframes.map((kf) => ({
        ...kf,
        id: `kf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        time: kf.time + time,
      }));
      updateClipKeyframes(clipId, [
        ...(targetClip.keyframes || []),
        ...newKeyframes,
      ]);
    },
    [copiedKeyframes, tracks, updateClipKeyframes],
  );

  const handleSelectKeyframe = React.useCallback(
    (keyframeId: string, addToSelection: boolean) => {
      if (addToSelection) {
        setSelectedKeyframeIds((prev) =>
          prev.includes(keyframeId)
            ? prev.filter((id) => id !== keyframeId)
            : [...prev, keyframeId],
        );
      } else {
        setSelectedKeyframeIds([keyframeId]);
      }
    },
    [],
  );

  // ── Layout state (resizable columns and timeline band) ──────────
  const rootRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<ResizeTarget | null>(null);
  const [initialLayout] = useState(readEditorLayout);
  const [mediaWidth, setMediaWidth] = useState(initialLayout.mediaWidth);
  const [inspectorWidth, setInspectorWidth] = useState(initialLayout.inspectorWidth);
  const [chatWidth, setChatWidth] = useState(initialLayout.chatWidth);
  const [timelineVh, setTimelineVh] = useState(initialLayout.timelineVh);

  useEffect(() => {
    if (chatVisible) {
      setHasOpenedChat(true);
      setWorkspaceMode("create");
      if (compact) setCompactPanel("chat");
    } else {
      setWorkspaceMode((current) => current === "create" ? "edit" : current);
    }
  }, [chatVisible, compact]);

  const switchWorkspaceMode = useCallback((mode: WorkspaceMode) => {
    setWorkspaceMode(mode);
    if (mode === "create") {
      setHasOpenedChat(true);
      setPanelVisible("agentChat", true);
      if (compact) setCompactPanel("chat");
    } else {
      setPanelVisible("agentChat", false);
      if (compact) setCompactPanel("timeline");
    }
  }, [compact, setPanelVisible]);

  const resetEditorLayout = useCallback(() => {
    setMediaWidth(window.innerWidth < 1600 ? MIN_MEDIA_W : DEFAULT_MEDIA_W);
    setInspectorWidth(window.innerWidth < 1600 ? MIN_INSPECTOR_W : DEFAULT_INSPECTOR_W);
    setChatWidth(DEFAULT_CHAT_W);
    setTimelineVh(DEFAULT_TIMELINE_VH);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(EDITOR_LAYOUT_STORAGE_KEY, JSON.stringify({
          mediaWidth,
          inspectorWidth,
          chatWidth,
          timelineVh,
        }));
      } catch {
        // Layout persistence is an enhancement; keep editing if storage is unavailable.
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [mediaWidth, inspectorWidth, chatWidth, timelineVh]);
  const openCompactPanel = (panel: typeof compactPanel) => {
    setCompactPanel(panel);
    setPanelVisible("agentChat", panel === "chat");
    if (panel === "chat") setHasOpenedChat(true);
  };

  const mediaRef = useRef(mediaWidth);
  const inspectorRef = useRef(inspectorWidth);
  const chatRef = useRef(chatWidth);
  useEffect(() => {
    mediaRef.current = mediaWidth;
  }, [mediaWidth]);
  useEffect(() => {
    inspectorRef.current = inspectorWidth;
  }, [inspectorWidth]);
  useEffect(() => {
    chatRef.current = chatWidth;
  }, [chatWidth]);

  const beginResize = useCallback(
    (target: ResizeTarget) => (e: React.MouseEvent) => {
      e.preventDefault();
      resizeRef.current = target;
      document.body.style.cursor =
        target === "timeline" ? "row-resize" : "col-resize";
      document.body.style.userSelect = "none";
    },
    [],
  );

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const root = rootRef.current;
      const target = resizeRef.current;
      if (!root || !target) return;
      const rect = root.getBoundingClientRect();
      const chatOpen =
        useUIStore.getState().panels.agentChat?.visible ?? false;
      const chatOffset = chatOpen ? chatRef.current + RESIZE_HANDLE : 0;

      if (target === "media") {
        const maxByStage =
          rect.width - (chatOpen ? 0 : inspectorRef.current) - chatOffset - MIN_STAGE_W;
        setMediaWidth(
          clamp(e.clientX - rect.left, MIN_MEDIA_W, Math.min(MAX_MEDIA_W, maxByStage)),
        );
        return;
      }
      if (target === "inspector") {
        const maxByStage =
          rect.width - mediaRef.current - chatOffset - MIN_STAGE_W;
        setInspectorWidth(
          clamp(
            rect.right - chatOffset - e.clientX,
            MIN_INSPECTOR_W,
            Math.min(MAX_INSPECTOR_W, maxByStage),
          ),
        );
        return;
      }
      if (target === "chat") {
        const maxByStage =
          rect.width -
          mediaRef.current -
          2 * RESIZE_HANDLE -
          MIN_STAGE_W;
        setChatWidth(
          clamp(
            rect.right - e.clientX,
            MIN_CHAT_W,
            Math.min(MAX_CHAT_W, maxByStage),
          ),
        );
        return;
      }
      // timeline: vh based on the distance from bottom of the viewport
      const vh = ((window.innerHeight - e.clientY) / window.innerHeight) * 100;
      setTimelineVh(clamp(vh, MIN_TIMELINE_VH, MAX_TIMELINE_VH));
    };

    const onUp = () => {
      resizeRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  // Reflect resized panel sizes back into CSS variables so child styles
  // (timeline header padding, etc.) can react.
  useEffect(() => {
    const r = rootRef.current;
    if (!r) return;
    const tlVh = timelineMaximized ? COMPACT_TIMELINE_VH : timelineVh;
    r.style.setProperty("--media-w", `${mediaWidth}px`);
    r.style.setProperty("--inspector-w", `${inspectorWidth}px`);
    r.style.setProperty("--chat-w", `${chatWidth}px`);
    r.style.setProperty("--tl-height", `${tlVh}vh`);
  }, [mediaWidth, inspectorWidth, chatWidth, timelineVh, timelineMaximized]);

  if (initializing || !initialized) {
    return (
      <div className="w-full h-full bg-bg flex items-center justify-center">
        <div className="text-center">
          {initError ? (
            <div role="alert" className="max-w-md space-y-4 px-6">
              <Text type="body" weight="bold">编辑器无法启动</Text>
              <Text type="supporting" className="text-status-error text-xs">{initError}</Text>
              <Button label="重试" onClick={retry} variant="primary" />
            </div>
          ) : (
            <div role="status">
              <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin mx-auto mb-4" />
              <Text type="supporting" color="primary" className="text-fg-2 text-sm">正在初始化编辑器…</Text>
              <Text type="supporting" color="secondary" className="text-fg-muted text-xs mt-2">{initStatus}</Text>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── Render ───────────────────────────────────────────────────────
  // Grid template uses inline CSS for the resizable columns. The CSS
  // variables `--media-w`, `--inspector-w`, `--tl-height` are kept in
  // sync via the effect above so other components can use them too.
  const effectiveTimelineVh = timelineMaximized
    ? COMPACT_TIMELINE_VH
    : timelineVh;
  const isCreateMode = workspaceMode === "create";
  const isReviewMode = !compact && workspaceMode === "review";
  const gridStyle: React.CSSProperties = compact
    ? { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(220px, 48%) minmax(0, 1fr)", gridTemplateAreas: `'stage' '${compactPanel}'` }
    : isReviewMode
    ? {
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: `1fr ${RESIZE_HANDLE}px ${effectiveTimelineVh}vh`,
        gridTemplateAreas: "'stage' 'th' 'timeline'",
      }
    : isCreateMode
    ? {
        gridTemplateColumns: `${mediaWidth}px ${RESIZE_HANDLE}px minmax(0, 1fr) ${RESIZE_HANDLE}px ${chatWidth}px`,
        gridTemplateRows: `1fr ${RESIZE_HANDLE}px ${effectiveTimelineVh}vh`,
        gridTemplateAreas:
          "'media mh stage ch chat' 'th th th th th' 'timeline timeline timeline timeline timeline'",
      }
    : {
        gridTemplateColumns: `${mediaWidth}px ${RESIZE_HANDLE}px 1fr ${RESIZE_HANDLE}px ${inspectorWidth}px`,
        gridTemplateRows: `1fr ${RESIZE_HANDLE}px ${effectiveTimelineVh}vh`,
        gridTemplateAreas:
          "'media mh stage ih inspector' 'th th th th th' 'timeline timeline timeline timeline timeline'",
      };

  return (
    <div
      ref={rootRef}
      className={`editor-shell lg-ambient w-full h-full bg-bg text-fg overflow-hidden font-sans select-none relative z-20 flex flex-col ${compact ? "editor-compact" : ""}`}
    >
      <Toolbar />
      <div className="editor-mode-strip" hidden={compact}>
        <nav className="editor-mode-switch" aria-label="工作区模式">
          {([
            ["edit", "剪辑"],
            ["create", "AI 创作"],
            ["review", "审片"],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={workspaceMode === mode}
              onClick={() => switchWorkspaceMode(mode)}
              className={workspaceMode === mode ? "editor-mode-button is-active" : "editor-mode-button"}
            >
              {label}
            </button>
          ))}
        </nav>
        <span className="editor-mode-hint">
          {workspaceMode === "edit" && "素材、预览、属性与时间线"}
          {workspaceMode === "create" && "与 AI 协作规划并制作内容"}
          {workspaceMode === "review" && "专注预览与时间线审片"}
        </span>
        <button type="button" className="editor-layout-reset" onClick={resetEditorLayout}>
          恢复默认布局
        </button>
      </div>

      <div className="editor-body flex-1 min-h-0 flex">
        <div className="editor-rail" hidden={(compact && compactPanel !== "media") || isReviewMode}><EditorActionRail /></div>
        <div
          className={`editor-workspace flex-1 min-w-0 min-h-0 grid gap-2.5 bg-transparent p-2.5 ${isCreateMode && !compact ? "ai-workspace-grid" : ""} ${isReviewMode ? "editor-review-workspace" : ""}`}
          style={gridStyle}
        >
        <div
          id="editor-panel-media"
          hidden={(compact && compactPanel !== "media") || isReviewMode}
          className="editor-panel lg-glass min-w-0 min-h-0 overflow-hidden rounded-[18px] border border-border shadow-sm"
          style={{ gridArea: "media" }}
        >
          <PanelErrorBoundary name="Media">
            <AssetsPanel />
          </PanelErrorBoundary>
        </div>

        <div
          hidden={compact || isReviewMode}
          className="editor-resizer grid place-items-center cursor-col-resize group/h"
          style={{ gridArea: "mh" }}
          onMouseDown={beginResize("media")}
          role="separator"
          aria-label="调整素材面板宽度"
          aria-orientation="vertical"
          aria-valuenow={mediaWidth}
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setMediaWidth((w) => clamp(w + (e.key === "ArrowRight" ? 20 : -20), MIN_MEDIA_W, MAX_MEDIA_W)); } }}
          onDoubleClick={() => setMediaWidth(window.innerWidth < 1600 ? MIN_MEDIA_W : DEFAULT_MEDIA_W)}
        >
          <span className="h-10 w-1 rounded-full bg-transparent group-hover/h:bg-accent/40 transition-colors" />
        </div>

        <div
          className="editor-stage bg-stage-bg min-w-0 min-h-0 overflow-hidden rounded-[18px] border border-border shadow-sm"
          style={{ gridArea: "stage" }}
        >
          <PanelErrorBoundary name="Stage">
            <Preview />
          </PanelErrorBoundary>
        </div>

        <div
          hidden={compact || isCreateMode || isReviewMode}
          className="editor-resizer grid place-items-center cursor-col-resize group/h"
          style={{ gridArea: "ih" }}
          onMouseDown={beginResize("inspector")}
          role="separator"
          aria-label="调整属性面板宽度"
          aria-orientation="vertical"
          aria-valuenow={inspectorWidth}
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setInspectorWidth((w) => clamp(w + (e.key === "ArrowLeft" ? 20 : -20), MIN_INSPECTOR_W, MAX_INSPECTOR_W)); } }}
          onDoubleClick={() => setInspectorWidth(window.innerWidth < 1600 ? MIN_INSPECTOR_W : DEFAULT_INSPECTOR_W)}
        >
          <span className="h-10 w-1 rounded-full bg-transparent group-hover/h:bg-accent/40 transition-colors" />
        </div>

        <div
          id="editor-panel-inspector"
          hidden={(compact && compactPanel !== "inspector") || isCreateMode || isReviewMode}
          className="editor-panel lg-glass min-w-0 min-h-0 overflow-hidden rounded-[18px] border border-border shadow-sm"
          style={{ gridArea: "inspector" }}
        >
          <PanelErrorBoundary name="Inspector">
            <InspectorPanel />
          </PanelErrorBoundary>
        </div>

        {hasOpenedChat && (
          <>
            <div
              hidden={compact || !chatVisible || !isCreateMode}
              className="ai-chat-resizer editor-resizer grid place-items-center cursor-col-resize group/h"
              style={{ gridArea: "ch" }}
              onMouseDown={beginResize("chat")}
              role="separator"
              aria-label="调整 AI 面板宽度"
              aria-orientation="vertical"
              aria-valuenow={chatWidth}
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setChatWidth((w) => clamp(w + (e.key === "ArrowLeft" ? 20 : -20), MIN_CHAT_W, MAX_CHAT_W)); } }}
              onDoubleClick={() => setChatWidth(DEFAULT_CHAT_W)}
            >
              <span className="h-10 w-1 rounded-full bg-transparent group-hover/h:bg-accent/40 transition-colors" />
            </div>

            <div
              id="editor-panel-chat"
              hidden={!chatVisible || !isCreateMode || (compact && compactPanel !== "chat")}
              className="editor-panel lg-glass min-w-0 min-h-0 overflow-hidden rounded-[18px] border border-border shadow-sm"
              style={{ gridArea: "chat" }}
            >
              <PanelErrorBoundary name="AI Editor">
                <React.Suspense
                  fallback={
                    <div className="grid h-full place-items-center text-xs text-fg-muted">
                      Loading AI Editor…
                    </div>
                  }
                >
                  <ChatPanel
                    onClose={() => { setPanelVisible("agentChat", false); if (compact) setCompactPanel("timeline"); }}
                  />
                </React.Suspense>
              </PanelErrorBoundary>
            </div>
          </>
        )}

        <div
          hidden={compact}
          className="editor-resizer grid place-items-center cursor-row-resize group/h"
          style={{ gridArea: "th" }}
          onMouseDown={beginResize("timeline")}
          role="separator"
          aria-label="调整时间线高度"
          aria-orientation="horizontal"
          aria-valuenow={timelineVh}
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); setTimelineVh((h) => clamp(h + (e.key === "ArrowUp" ? 2 : -2), MIN_TIMELINE_VH, MAX_TIMELINE_VH)); } }}
          onDoubleClick={() => setTimelineVh(DEFAULT_TIMELINE_VH)}
        >
          <span className="w-10 h-1 rounded-full bg-transparent group-hover/h:bg-accent/40 transition-colors" />
        </div>

        <div
          id="editor-panel-timeline"
          hidden={compact && compactPanel !== "timeline"}
          className="editor-panel lg-glass min-w-0 min-h-0 overflow-hidden flex flex-col rounded-[18px] border border-border shadow-sm"
          style={{ gridArea: "timeline" }}
        >
          {panels.audioMixer?.visible && (
            <div className="shrink-0 border-b border-border">
              <PanelErrorBoundary name="Audio Mixer">
                <AudioMixer
                  visible
                  onClose={() => setPanelVisible("audioMixer", false)}
                />
              </PanelErrorBoundary>
            </div>
          )}

          {compact && selectedItems.length > 0 && (
            <button type="button" onClick={() => openCompactPanel("inspector")} className="shrink-0 text-xs text-accent bg-accent/10">
              Edit selected clip · trim, captions, audio & effects
            </button>
          )}
          <div className="flex-1 min-h-0 flex">
            <div className="flex-1 min-w-0 min-h-0">
              <PanelErrorBoundary name="Timeline">
                <Timeline />
              </PanelErrorBoundary>
            </div>

            {keyframeEditorOpen && (
              <div className="shrink-0 min-w-0 border-l border-border">
                <PanelErrorBoundary name="Keyframe Editor">
                  <KeyframeEditorPanel
                    clip={selectedClip}
                    onClose={() => setKeyframeEditorOpen(false)}
                    onUpdateKeyframe={handleUpdateKeyframe}
                    onDeleteKeyframe={handleDeleteKeyframe}
                    onCopyKeyframes={handleCopyKeyframes}
                    onPasteKeyframes={handlePasteKeyframes}
                    selectedKeyframeIds={selectedKeyframeIds}
                    onSelectKeyframe={handleSelectKeyframe}
                    copiedKeyframes={copiedKeyframes}
                  />
                </PanelErrorBoundary>
              </div>
            )}
          </div>
        </div>
      </div>
      </div>

      {compact && (
        <nav aria-label="Editor workspace" className="editor-workspace-tabs">
          {([
            ["timeline", "Timeline"], ["media", "Media"], ["inspector", "Edit"], ["chat", "AI"],
          ] as const).map(([panel, label]) => (
            <button key={panel} type="button" aria-controls={`editor-panel-${panel}`} aria-pressed={compactPanel === panel}
              onClick={() => openCompactPanel(panel)} className={compactPanel === panel ? "text-accent bg-accent/10" : "text-fg-muted"}>
              {label}
            </button>
          ))}
        </nav>
      )}

      <KeyboardShortcutsOverlay
        isOpen={showShortcutsOverlay}
        onClose={() => setShowShortcutsOverlay(false)}
      />

      <SpotlightTour />
      <MoGraphTour />
    </div>
  );
};

export default EditorInterface;
