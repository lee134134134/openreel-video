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
import { ToolcraftClickableCard as ClickableCard } from "@openreel/ui";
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

const OpenVideoLogo: React.FC<{ className?: string }> = ({ className = "" }) => (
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
      <div className="fixed inset-0 z-50 bg-background flex flex-col">
        <header className="flex items-center justify-between px-6 py-4 border-b border-border">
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
      <div className="fixed inset-0 z-50 bg-background flex flex-col">
        <header className="flex items-center justify-between px-6 py-4 border-b border-border">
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
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(0,113,227,0.04),transparent_60%)]" />

      <div className="relative flex min-h-full flex-col items-center px-6 py-10">
        <div className="my-auto w-full max-w-3xl">
          <div className="flex flex-col items-center text-center mb-12">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-12 h-12 text-primary">
                <OpenVideoLogo className="w-full h-full" />
              </div>
              <Text type="body" color="primary" weight="semibold" className="text-xl text-text-primary tracking-tight">
                Open Video
              </Text>
            </div>

            <Text type="body" color="primary" weight="bold" className="text-4xl sm:text-5xl text-text-primary tracking-tight mb-3">
              一句话出成片
            </Text>
            <Text type="supporting" color="secondary" className="text-xl text-text-secondary mb-8">
              描述你的想法，AI 即刻生成专业视频。
            </Text>
            <Text type="supporting" color="secondary" className="text-base text-text-muted max-w-md">
              选择一个画幅开始创作，随时可以更改。
            </Text>
          </div>

          <div className="mb-6 grid grid-cols-1 gap-4 sm:mb-8 sm:grid-cols-3">
            {FORMAT_OPTIONS.map((option) => {
              const Icon = option.icon;

              return (
                <ClickableCard
                  key={option.id}
                  label={`新建${option.label}项目`}
                  onClick={() => handleCreateProject(option)}
                  padding={6}
                  variant="muted"
                  className="
                    group relative flex flex-col items-center rounded-2xl
                    border border-border bg-background-secondary p-6
                    transition-all duration-200
                    hover:-translate-y-0.5 hover:border-primary/40 hover:bg-background-tertiary hover:shadow-sm
                    active:translate-y-0 active:scale-[0.99] active:border-primary active:bg-selected
                  "
                >
                  <div className="relative z-10 flex flex-col items-center">
                    <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-xl bg-background-tertiary transition-colors duration-200 group-hover:bg-primary/10 group-active:bg-primary">
                      <Icon
                        size={28}
                        className="text-text-muted transition-colors group-hover:text-primary group-active:text-white"
                      />
                    </div>

                    <Text
                      type="body"
                      color="primary"
                      weight="semibold"
                      className="mb-1 text-lg text-text-primary transition-colors group-hover:text-primary group-active:text-primary"
                    >
                      {option.label}
                    </Text>
                    <Text type="supporting" color="secondary" className="mb-3 text-sm text-text-muted">
                      {option.description}
                    </Text>
                    <span className="rounded border border-border bg-background px-2 py-1 text-xs font-mono text-text-muted/70">
                      {option.dimensions}
                    </span>

                    <span className="mt-4 inline-flex items-center gap-1 text-sm font-semibold text-primary">
                      开始创作
                      <ArrowRight
                        size={14}
                        className="transition-transform duration-200 group-hover:translate-x-1 group-active:translate-x-1.5"
                      />
                    </span>
                  </div>
                </ClickableCard>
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

          <Text type="supporting" color="secondary" className="text-xs text-text-muted/60">
            按{" "}
            <kbd className="px-1.5 py-0.5 bg-background-tertiary border border-border rounded text-text-muted font-mono text-[10px]">
              Esc
            </kbd>{" "}
            跳过
          </Text>
        </div>
      </div>
    </div>
  );
};

export default WelcomeScreen;
