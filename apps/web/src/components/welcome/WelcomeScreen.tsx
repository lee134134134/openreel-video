import { useState, useCallback, useEffect, lazy, Suspense } from "react";
import {
  Clock,
  Layers,
  ArrowRight,
  Smartphone,
  Monitor,
  Square,
  FolderOpen,
} from "@/icons/lucide-compat";
import { ToolcraftSwitchControl } from "@openreel/ui";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import { SOCIAL_MEDIA_PRESETS, type SocialMediaCategory } from "@openreel/core";
import { useRouter } from "../../hooks/use-router";
import { useEditorPreload } from "../../hooks/useEditorPreload";
import { useAnalytics, AnalyticsEvents } from "../../hooks/useAnalytics";

const TemplateGallery = lazy(() =>
  import("./TemplateGallery").then((module) => ({ default: module.TemplateGallery })),
);
const RecentProjects = lazy(() =>
  import("./RecentProjects").then((module) => ({ default: module.RecentProjects })),
);

const LoadingView = () => <div role="status" className="p-6 text-center text-text-secondary">加载中…</div>;

interface FormatOption {
  id: string;
  preset: SocialMediaCategory;
  label: string;
  description: string;
  dimensions: string;
  icon: React.ElementType;
}

const FORMAT_OPTIONS: FormatOption[] = [
  {
    id: "vertical",
    preset: "tiktok",
    label: "竖版",
    description: "抖音 / Reels / Shorts",
    dimensions: "1080 × 1920",
    icon: Smartphone,
  },
  {
    id: "horizontal",
    preset: "youtube-video",
    label: "横版",
    description: "YouTube / Vimeo / 网页",
    dimensions: "1920 × 1080",
    icon: Monitor,
  },
  {
    id: "square",
    preset: "instagram-post",
    label: "方形",
    description: "Instagram / Facebook",
    dimensions: "1080 × 1080",
    icon: Square,
  },
];

const RunReelVideoLogo: React.FC<{ className?: string }> = ({ className = "" }) => (
  <svg
    viewBox="0 0 490 490"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
  >
    <path
      d="M245 24.5C123.223 24.5 24.5 123.223 24.5 245s98.723 220.5 220.5 220.5 220.5-98.723 220.5-220.5S366.777 24.5 245 24.5Z"
      stroke="currentColor"
      strokeWidth="30.625"
    />
    <g>
      <path
        d="M245 98v73.5"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="M392 245h-73.5"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="M245 392v-73.5"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="M98 245h73.5"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="m348.941 141.059-51.965 51.965"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="m348.941 348.941-51.965-51.965"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="m141.059 348.941 51.965-51.965"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
      <path
        d="m141.059 141.059 51.965 51.965"
        stroke="currentColor"
        strokeWidth="24.5"
        strokeLinecap="round"
      />
    </g>
    <path
      d="M294 245a49 49 0 0 1-49 49 49 49 0 0 1-49-49 49 49 0 0 1 98 0"
      fill="currentColor"
    />
  </svg>
);

type ViewMode = "home" | "templates" | "recent";

interface WelcomeScreenProps {
  initialTab?: "templates" | "recent";
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({ initialTab }) => {
  const setSkipWelcomeScreen = useUIStore(
    (state) => state.setSkipWelcomeScreen,
  );
  const skipWelcomeScreen = useUIStore((state) => state.skipWelcomeScreen);
  const createNewProject = useProjectStore((state) => state.createNewProject);
  const { navigate } = useRouter();
  const { track } = useAnalytics();

  const [viewMode, setViewMode] = useState<ViewMode>(initialTab ?? "home");

  useEditorPreload(true);

  const handleCreateProject = useCallback(
    (option: FormatOption) => {
      const preset = SOCIAL_MEDIA_PRESETS[option.preset];
      createNewProject(`新建${option.label}视频`, {
        width: preset.width,
        height: preset.height,
        frameRate: preset.frameRate,
      });
      track(AnalyticsEvents.PROJECT_CREATED, {
        preset: option.preset,
        width: preset.width,
        height: preset.height,
        frameRate: preset.frameRate ?? 30,
        source: "quick_start",
      });
      navigate("editor");
    },
    [createNewProject, navigate, track],
  );

  const handleTemplateApplied = useCallback(() => {
    navigate("editor");
  }, [navigate]);

  const handleProjectSelected = useCallback(() => {
    navigate("editor");
  }, [navigate]);

  useEffect(() => {
    if (skipWelcomeScreen) {
      navigate("editor");
    }
  }, [skipWelcomeScreen, navigate]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (viewMode !== "home") {
          setViewMode("home");
        } else {
          navigate("editor");
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [navigate, viewMode]);

  if (viewMode === "templates") {
    return (
      <div className="lg-ambient fixed inset-0 z-50 flex flex-col bg-background">
        <header className="lg-glass-thin flex items-center justify-between border-b border-border px-5 py-3">
          <Button
            label="返回"
            variant="ghost"
            size="sm"
            icon={<ArrowRight className="rotate-180" size={16} aria-hidden />}
            onClick={() => setViewMode("home")}
          />
          <Text type="label" color="primary" weight="medium" className="text-sm text-text-primary">模板</Text>
          <div className="w-16" />
        </header>
        <div className="flex-1 overflow-y-auto p-6">
          <Suspense fallback={<LoadingView />}>
            <TemplateGallery onTemplateApplied={handleTemplateApplied} />
          </Suspense>
        </div>
      </div>
    );
  }

  if (viewMode === "recent") {
    return (
      <div className="lg-ambient fixed inset-0 z-50 flex flex-col bg-background">
        <header className="lg-glass-thin flex items-center justify-between border-b border-border px-5 py-3">
          <Button
            label="返回"
            variant="ghost"
            size="sm"
            icon={<ArrowRight className="rotate-180" size={16} aria-hidden />}
            onClick={() => setViewMode("home")}
          />
          <Text type="label" color="primary" weight="medium" className="text-sm text-text-primary">
            最近项目
          </Text>
          <div className="w-16" />
        </header>
        <div className="flex-1 overflow-y-auto p-6">
          <Suspense fallback={<LoadingView />}>
            <RecentProjects onProjectSelected={handleProjectSelected} />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <div className="lg-ambient fixed inset-0 z-50 overflow-y-auto bg-background">
      <div className="relative flex min-h-full flex-col items-center px-6 py-10">
        <div className="my-auto w-full max-w-3xl">
          <div className="mb-14 flex flex-col items-center text-center">
            <div className="mb-7 flex items-center gap-3">
              <div className="h-11 w-11 text-primary">
                <RunReelVideoLogo className="h-full w-full" />
              </div>
              <span className="text-[15px] font-semibold tracking-tight text-text-primary">
                RunReel Video
              </span>
            </div>

            <h1 className="lg-display mb-4 max-w-xl text-[42px] text-text-primary sm:text-[56px]">
              一句话出成片
            </h1>
            <p className="lg-body mb-9 max-w-lg text-[19px] text-text-secondary">
              描述你的想法，AI 即刻生成专业视频。
            </p>
            <p className="text-[14px] tracking-tight text-text-muted">
              选择一个画幅开始创作，随时可以更改。
            </p>
          </div>

          <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
            {FORMAT_OPTIONS.map((option) => {
              const Icon = option.icon;

              return (
                <button
                  key={option.id}
                  type="button"
                  aria-label={`新建${option.label}项目`}
                  onClick={() => handleCreateProject(option)}
                  className="lg-card group flex flex-col items-center p-6 text-center"
                >
                  <div className="relative z-10 flex flex-col items-center">
                    <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-[18px] bg-background-tertiary transition-colors duration-300 group-hover:bg-primary/10">
                      <Icon
                        size={28}
                        className="text-text-muted transition-colors duration-300 group-hover:text-primary"
                      />
                    </div>

                    <span className="mb-1 text-[17px] font-semibold tracking-tight text-text-primary transition-colors group-hover:text-primary">
                      {option.label}
                    </span>
                    <span className="mb-3 text-[13px] text-text-muted">
                      {option.description}
                    </span>
                    <span className="rounded-full border border-border bg-background px-2.5 py-1 font-mono text-[10.5px] tabular-nums text-text-muted/80">
                      {option.dimensions}
                    </span>

                    <span className="mt-5 inline-flex items-center gap-1 text-[12px] font-semibold text-primary">
                      开始创作
                      <ArrowRight
                        size={14}
                        className="transition-transform duration-300 group-hover:translate-x-1"
                      />
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mx-auto grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-3">
            <Button
              label="浏览模板"
              variant="secondary"
              size="lg"
              icon={<Layers size={16} aria-hidden />}
              onClick={() => setViewMode("templates")}
              className="w-full"
            />
            <Button
              label="最近项目"
              variant="secondary"
              size="lg"
              icon={<Clock size={16} aria-hidden />}
              onClick={() => setViewMode("recent")}
              className="w-full"
            />
            <Button
              label="打开编辑器"
              variant="primary"
              size="lg"
              icon={<FolderOpen size={16} aria-hidden />}
              onClick={() => navigate("editor")}
              className="w-full"
            />
          </div>
        </div>

        <div className="mt-10 flex items-center gap-4 pb-2">
          <div className="flex items-center gap-2">
            <ToolcraftSwitchControl
              label="启动时不再显示"
              checked={skipWelcomeScreen}
              onCheckedChange={setSkipWelcomeScreen}
            />
          </div>

          <span className="text-text-muted/30">·</span>

          <span className="text-[11px] text-text-muted/70">
            按 <kbd>Esc</kbd> 跳过
          </span>
        </div>
      </div>
    </div>
  );
};

export default WelcomeScreen;
