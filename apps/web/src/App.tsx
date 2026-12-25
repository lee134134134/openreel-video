import { useEffect, useCallback, useRef, useState, lazy, Suspense } from "react";
import { ToastContainer } from "./components/Toast";
import { MobileBlocker } from "./components/MobileBlocker";
import { WelcomeScreen } from "./components/welcome";
import { RecoveryDialog } from "./components/welcome/RecoveryDialog";
import { useUIStore } from "./stores/ui-store";
import { useProjectStore } from "./stores/project-store";
import { useRouter } from "./hooks/use-router";
import { useProjectRecovery } from "./hooks/useProjectRecovery";
import { useKieAIPoller } from "./hooks/useKieAIPoller";
import { SOCIAL_MEDIA_PRESETS, type SocialMediaCategory } from "@openreel/core";
import { ToolcraftText as Text } from "@openreel/ui";

const EditorInterface = lazy(() =>
  import("./components/editor/EditorInterface").then((m) => ({
    default: m.EditorInterface,
  }))
);
const ScriptViewDialog = lazy(() =>
  import("./components/editor/ScriptViewDialog").then((m) => ({ default: m.ScriptViewDialog })),
);
const SearchModal = lazy(() =>
  import("./components/editor/SearchModal").then((m) => ({ default: m.SearchModal })),
);
const MotionCreatorApp = lazy(() =>
  import("./motion/MotionCreatorApp").then((module) => ({
    default: module.MotionCreatorApp,
  }))
);
const SharePage = lazy(() =>
  import("./pages/SharePage").then((m) => ({ default: m.SharePage })),
);
const LoadingSpinner: React.FC<{ message: string }> = ({ message }) => (
  <div className="h-screen w-screen bg-background flex flex-col items-center justify-center">
    <div className="w-10 h-10 border-2 border-primary border-t-transparent rounded-full animate-spin mb-3" />
    <Text type="supporting" color="secondary" className="text-sm text-text-secondary">{message}</Text>
  </div>
);

const PRESET_DIMENSIONS: Record<string, SocialMediaCategory> = {
  "1080x1920": "tiktok",
  "1920x1080": "youtube-video",
  "1080x1080": "instagram-post",
  "720x1280": "instagram-stories",
  "1280x720": "youtube-video",
};

function App() {
  const activeModal = useUIStore((state) => state.activeModal);
  const closeModal = useUIStore((state) => state.closeModal);
  const skipWelcomeScreen = useUIStore((state) => state.skipWelcomeScreen);
  const openSearchModal = useUIStore((state) => state.openModal);
  const [hasOpenedScriptView, setHasOpenedScriptView] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const createNewProject = useProjectStore((state) => state.createNewProject);
  const hasOpenProject = useProjectStore((state) => state.hasOpenProject);
  const { isChecking, showDialog, availableSaves, recover, dismiss, clearAll, clearSave } = useProjectRecovery();

  const { route, params, navigate, parsedDimensions, fps } = useRouter();
  const hasHandledInitialRoute = useRef(false);
  const isMotionHost =
    typeof window !== "undefined" &&
    window.location.hostname.startsWith("motion.");
  const isMotionSurface = isMotionHost || route === "motion";
  useKieAIPoller();
  const showWelcome =
    ["welcome", "templates", "recent"].includes(route) && !skipWelcomeScreen;
  const isSharePage = route === "share" && params.shareId;

  useEffect(() => {
    if (activeModal === "scriptView") setHasOpenedScriptView(true);
  }, [activeModal]);

  useEffect(() => {
    if (hasHandledInitialRoute.current || isChecking || showDialog || isRecovering) return;

    if (isMotionSurface) {
      hasHandledInitialRoute.current = true;
    } else if (route === "new") {
      hasHandledInitialRoute.current = true;

      let projectName = "新建项目";
      let width = 1920;
      let height = 1080;
      let frameRate = fps;

      if (params.preset) {
        const presetKey = params.preset as SocialMediaCategory;
        const preset = SOCIAL_MEDIA_PRESETS[presetKey];
        if (preset) {
          width = preset.width;
          height = preset.height;
          frameRate = params.fps ? fps : (preset.frameRate || fps);
          projectName = `New ${presetKey.charAt(0).toUpperCase() + presetKey.slice(1).replace(/-/g, " ")} Project`;
        }
      } else if (parsedDimensions) {
        width = parsedDimensions.width;
        height = parsedDimensions.height;

        const dimensionKey = `${width}x${height}`;
        const matchingPreset = PRESET_DIMENSIONS[dimensionKey];
        if (matchingPreset) {
          const preset = SOCIAL_MEDIA_PRESETS[matchingPreset];
          frameRate = params.fps ? fps : (preset.frameRate || fps);
        }

        const aspectRatio = width / height;
        if (aspectRatio < 1) {
          projectName = "新建竖版视频";
        } else if (aspectRatio > 1) {
          projectName = "新建横版视频";
        } else {
          projectName = "新建方形视频";
        }
      }

      createNewProject(projectName, { width, height, frameRate });
      navigate("editor");
    } else if (route === "editor" && skipWelcomeScreen) {
      hasHandledInitialRoute.current = true;
    } else if (["welcome", "templates", "recent"].includes(route)) {
      hasHandledInitialRoute.current = true;
    }
  }, [
    route,
    isMotionSurface,
    params,
    parsedDimensions,
    fps,
    createNewProject,
    navigate,
    skipWelcomeScreen,
    isChecking,
    showDialog,
    isRecovering,
  ]);

  useEffect(() => {
    // Recovery owns the choice until it settles. A bare editor URL still needs
    // a real project for autosave and preview-proxy lifecycle subscriptions.
    if (showWelcome || isSharePage || isMotionSurface || route === "new" || isChecking || showDialog || isRecovering || hasOpenProject) return;
    createNewProject("新建项目");
  }, [showWelcome, isSharePage, isMotionSurface, route, isChecking, showDialog, isRecovering, hasOpenProject, createNewProject]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === "Escape" && route !== "editor" && !isMotionSurface) {
        navigate("editor");
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        openSearchModal("search");
      }
    },
    [route, isMotionSurface, navigate, openSearchModal],
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  const initialTab =
    route === "templates"
      ? "templates"
      : route === "recent"
        ? "recent"
        : undefined;

  return (
    <div className="h-screen h-[100dvh] w-screen bg-background text-text-primary overflow-hidden">
      <MobileBlocker />
      {isMotionSurface ? (
        <Suspense fallback={<LoadingSpinner message="正在加载 Motion Creator…" />}>
          <MotionCreatorApp />
        </Suspense>
      ) : isSharePage ? (
        <Suspense fallback={<LoadingSpinner message="正在加载分享的视频…" />}>
          <SharePage shareId={params.shareId!} />
        </Suspense>
      ) : showWelcome ? (
        <WelcomeScreen initialTab={initialTab} />
      ) : !hasOpenProject || route === "new" ? (
        <LoadingSpinner message={isChecking ? "正在检查已保存的项目…" : showDialog ? "选择一个已保存的项目，或重新开始…" : "正在打开项目…"} />
      ) : (
        <Suspense fallback={<LoadingSpinner message="正在加载编辑器…" />}>
          <EditorInterface />
        </Suspense>
      )}
      <ToastContainer />
      <Suspense fallback={null}>
        {(hasOpenedScriptView || activeModal === "scriptView") && <ScriptViewDialog isOpen={activeModal === "scriptView"} onClose={closeModal} />}
        {activeModal === "search" && <SearchModal isOpen onClose={closeModal} />}
      </Suspense>
      {showDialog && availableSaves.length > 0 && (
        <RecoveryDialog
          saves={availableSaves}
          onRecover={async (saveId) => {
            // Loading a snapshot updates the store before the hash navigation
            // settles. Claim the initial route first so /new cannot replace it.
            const previouslyHandled = hasHandledInitialRoute.current;
            hasHandledInitialRoute.current = true;
            setIsRecovering(true);
            let success = false;
            try {
              success = await recover(saveId);
              if (success) navigate("editor");
            } finally {
              if (!success) hasHandledInitialRoute.current = previouslyHandled;
              setIsRecovering(false);
            }
          }}
          onDismiss={dismiss}
          onClearAll={clearAll}
          onDeleteSave={clearSave}
        />
      )}
    </div>
  );
}

export default App;
