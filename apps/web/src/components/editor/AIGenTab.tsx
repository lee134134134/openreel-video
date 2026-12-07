import React, { useState, useCallback } from "react";
import {
  AudioLines,
  Clapperboard,
  Subtitles,
  UserRound,
  ChevronRight,
  Wand2,
} from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftClickableCard as ClickableCard } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { AutoCaptionPanel } from "./inspector/AutoCaptionPanel";
import { TextToSpeechPanel } from "./inspector/TextToSpeechPanel";
import { AvatarPresenterPanel } from "./inspector/AvatarPresenterPanel";
import { useTtsAudioStore } from "../../stores/tts-store";
import { useUIStore } from "../../stores/ui-store";
import { toast } from "../../stores/notification-store";

type FeatureId = "avatar" | "tts" | "captions" | null;

interface FeatureButtonProps {
  icon: React.ElementType;
  title: string;
  description: string;
  isActive: boolean;
  onClick: () => void;
}

// Compact icon-button tile for the AI workbench grid.
const FeatureIconButton: React.FC<FeatureButtonProps> = ({
  icon: Icon,
  title,
  description,
  isActive,
  onClick,
}) => (
  <ClickableCard
    label={title}
    onClick={onClick}
    padding={0}
    variant={isActive ? "blue" : "default"}
    className={`group w-full min-w-0 shadow-[0_1px_2px_rgba(0,0,0,0.04)] ${
      isActive
        ? "border-accent/35 bg-accent-soft ring-1 ring-accent/25"
        : "border-black/[0.06] bg-white/75 hover:bg-white hover:border-black/10 dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.1]"
    }`}
    title={description}
  >
    <div className="flex w-full flex-col items-center justify-center gap-1.5 px-1.5 py-2.5 text-center">
      <div
        className={`grid h-9 w-9 shrink-0 place-items-center rounded-[10px] transition-all duration-150 ${
          isActive
            ? "bg-accent text-white shadow-sm"
            : "bg-black/[0.04] text-fg-2 group-hover:bg-black/[0.07] group-hover:scale-[1.02] dark:bg-white/10 dark:text-fg-2 dark:group-hover:bg-white/15"
        }`}
      >
        <Icon size={17} aria-hidden />
      </div>
      <Text
        type="label"
        weight="bold"
        maxLines={2}
        className="text-[10px] leading-3 text-fg"
      >
        {title}
      </Text>
    </div>
  </ClickableCard>
);

type SectionTone = "blue" | "violet" | "emerald";

interface FeatureSectionProps {
  title: string;
  icon: React.ElementType;
  tone: SectionTone;
  children: React.ReactNode;
}

const toneStyles: Record<
  SectionTone,
  { panel: string; iconWrap: string; icon: string; label: string }
> = {
  blue: {
    panel: "bg-blue-500/[0.06] border-blue-500/15 dark:bg-blue-400/[0.08] dark:border-blue-400/15",
    iconWrap: "bg-blue-500/12 dark:bg-blue-400/15",
    icon: "text-blue-600 dark:text-blue-400",
    label: "text-blue-700/80 dark:text-blue-300/80",
  },
  violet: {
    panel: "bg-violet-500/[0.06] border-violet-500/15 dark:bg-violet-400/[0.08] dark:border-violet-400/15",
    iconWrap: "bg-violet-500/12 dark:bg-violet-400/15",
    icon: "text-violet-600 dark:text-violet-400",
    label: "text-violet-700/80 dark:text-violet-300/80",
  },
  emerald: {
    panel: "bg-emerald-500/[0.06] border-emerald-500/15 dark:bg-emerald-400/[0.08] dark:border-emerald-400/15",
    iconWrap: "bg-emerald-500/12 dark:bg-emerald-400/15",
    icon: "text-emerald-600 dark:text-emerald-400",
    label: "text-emerald-700/80 dark:text-emerald-300/80",
  },
};

const FeatureSection: React.FC<FeatureSectionProps> = ({
  title,
  icon: Icon,
  tone,
  children,
}) => {
  const t = toneStyles[tone];
  return (
    <div className={`min-w-0 rounded-2xl border p-2.5 ${t.panel}`}>
      <div className="mb-2 flex items-center gap-2 px-0.5">
        <div className={`grid h-5 w-5 shrink-0 place-items-center rounded-md ${t.iconWrap}`}>
          <Icon size={11} className={t.icon} aria-hidden />
        </div>
        <Text type="supporting" weight="bold" className={`text-[10px] uppercase tracking-[0.04em] ${t.label}`}>
          {title}
        </Text>
      </div>
      <div className="grid grid-cols-3 gap-1.5 min-w-0">{children}</div>
    </div>
  );
};

export const AIGenTab: React.FC = () => {
  const [activeFeature, setActiveFeature] = useState<FeatureId>(null);
  const ttsHasUnsaved = useTtsAudioStore((s) => s.generatedAudio !== null && !s.isAudioSaved);

  const navigateAway = useCallback((next: FeatureId) => {
    if (activeFeature === "tts" && next !== "tts" && ttsHasUnsaved) {
      toast.warning("未保存的音频已丢弃", "下次请先保存到媒体库或下载保留。");
    }
    setActiveFeature(next);
  }, [activeFeature, ttsHasUnsaved]);

  const handleFeatureClick = (id: FeatureId) => {
    navigateAway(activeFeature === id ? null : id);
  };

  const openMovieStudio = useCallback(() => {
    useUIStore.getState().setChatMode("studio");
    useUIStore.getState().setPanelVisible("agentChat", true);
    toast.success("在右侧 AI 工作室开机", "写清题材、时长、主角与画面风格，AI 会先给分镜，再生成写实电影成片。");
  }, []);

  const renderActivePanel = () => {
    switch (activeFeature) {
      case "avatar":
        return <AvatarPresenterPanel />;
      case "captions":
        return <AutoCaptionPanel />;
      case "tts":
        return <TextToSpeechPanel />;
      default:
        return null;
    }
  };

  if (activeFeature) {
    return (
      <div className="flex-1 flex flex-col overflow-y-auto w-full min-w-0">
        <Button
          label="返回 AI 电影工作台"
          onClick={() => navigateAway(null)}
          variant="ghost"
          icon={<ChevronRight size={14} className="rotate-180" aria-hidden />}
          className="justify-start rounded-none border-b border-border bg-background-secondary shrink-0"
        />
        <div className="flex-1 w-full overflow-y-auto">
          <div className="p-4 w-full min-w-0 overflow-hidden">{renderActivePanel()}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 w-full overflow-y-auto bg-[linear-gradient(180deg,rgba(0,0,0,0.015)_0%,rgba(0,0,0,0)_120px)] dark:bg-[linear-gradient(180deg,rgba(255,255,255,0.03)_0%,rgba(255,255,255,0)_120px)]">
      <div className="p-3 space-y-2.5 min-w-0">
        <div className="flex items-center gap-2.5 px-0.5 pb-0.5">
          <div className="inline-flex items-center justify-center w-9 h-9 shrink-0 rounded-xl bg-gradient-to-b from-blue-500 to-blue-600 text-white shadow-[0_2px_6px_rgba(37,99,235,0.28)]">
            <Clapperboard size={17} aria-hidden />
          </div>
          <div className="min-w-0">
            <Text as="h2" type="label" weight="bold" display="block" className="leading-5 tracking-[-0.01em]">
              AI 电影工作台
            </Text>
            <Text type="supporting" color="secondary" display="block" className="text-[10px] leading-4">
              生成写实成片 → 数字人口播 → 对话继续剪辑
            </Text>
          </div>
        </div>

        <FeatureSection title="生成" icon={Wand2} tone="blue">
          <FeatureIconButton
            icon={Clapperboard}
            title="AI 电影成片"
            description="电影级写实画面、电影运镜与旁白"
            isActive={false}
            onClick={openMovieStudio}
          />
        </FeatureSection>

        <FeatureSection title="口播与声音" icon={UserRound} tone="violet">
          <FeatureIconButton
            icon={UserRound}
            title="真人口播"
            description="本机读表情，成片替换成卡通主播"
            isActive={activeFeature === "avatar"}
            onClick={() => handleFeatureClick("avatar")}
          />
          <FeatureIconButton
            icon={AudioLines}
            title="文字转语音"
            description="把文案直接变成电影旁白"
            isActive={activeFeature === "tts"}
            onClick={() => handleFeatureClick("tts")}
          />
        </FeatureSection>

        <FeatureSection title="字幕" icon={Subtitles} tone="emerald">
          <FeatureIconButton
            icon={Subtitles}
            title="自动字幕"
            description="按成片音频自动生成字幕轨"
            isActive={activeFeature === "captions"}
            onClick={() => handleFeatureClick("captions")}
          />
        </FeatureSection>
      </div>
    </div>
  );
};

export default AIGenTab;
