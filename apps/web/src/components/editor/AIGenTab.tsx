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

interface FeatureCardProps {
  icon: React.ElementType;
  title: string;
  description: string;
  isActive: boolean;
  onClick: () => void;
}

// Apple design language: restrained neutral cards with a single Action Blue
// accent for the active item, no rainbow icon tiles or gradients.
const FeatureCard: React.FC<FeatureCardProps> = ({
  icon: Icon,
  title,
  description,
  isActive,
  onClick,
}) => (
  <ClickableCard
    label={title}
    onClick={onClick}
    padding={3}
    variant={isActive ? "blue" : "default"}
    className={`w-full min-w-0 text-left group ${
      isActive
        ? "border-accent/40 bg-accent-soft ring-1 ring-accent/30"
        : "border-border bg-bg-1 hover:border-border-strong hover:bg-bg-2"
    }`}
  >
    <div className="flex items-center gap-3 min-w-0">
      <div
        className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl transition-colors ${
          isActive ? "bg-accent text-white" : "bg-bg-2 text-fg-3 group-hover:text-fg-2"
        }`}
      >
        <Icon size={19} aria-hidden />
      </div>
      <div className="flex-1 min-w-0 overflow-hidden">
        <div className="flex items-center justify-between gap-2">
          <Text type="label" weight="bold" maxLines={1} className="text-[13px] text-fg">
            {title}
          </Text>
          <ChevronRight
            size={14}
            className={`shrink-0 transition-transform ${isActive ? "rotate-90 text-accent" : "text-fg-muted group-hover:text-fg-3"}`}
            aria-hidden
          />
        </div>
        <Text type="supporting" color="secondary" display="block" maxLines={1} className="mt-0.5 text-[12px]">
          {description}
        </Text>
      </div>
    </div>
  </ClickableCard>
);

interface FeatureSectionProps {
  title: string;
  icon: React.ElementType;
  children: React.ReactNode;
}

const FeatureSection: React.FC<FeatureSectionProps> = ({ title, icon: Icon, children }) => (
  <div className="space-y-2 min-w-0">
    <div className="flex items-center gap-2 px-1">
      <Icon size={12} className="text-text-muted shrink-0" aria-hidden />
      <Text type="supporting" color="secondary" weight="bold" className="text-[10px] uppercase">
        {title}
      </Text>
    </div>
    <div className="space-y-1.5 min-w-0">{children}</div>
  </div>
);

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
    <div className="flex-1 w-full overflow-y-auto">
      <div className="p-4 space-y-6 min-w-0">
        <div className="text-center pb-2">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-accent-soft mb-3">
            <Clapperboard size={24} className="text-accent" aria-hidden />
          </div>
          <Text as="h2" type="label" weight="bold" display="block">
            AI 电影工作台
          </Text>
          <Text type="supporting" color="secondary" display="block" className="mt-1 text-[11px]">
            一条流程：生成写实成片 → 数字人口播 → 对话继续剪辑
          </Text>
        </div>

        <FeatureSection title="生成" icon={Wand2}>
          <FeatureCard
            icon={Clapperboard}
            title="AI 电影成片"
            description="电影级写实画面、电影运镜与旁白"
            isActive={false}
            onClick={openMovieStudio}
          />
        </FeatureSection>

        <FeatureSection title="口播与声音" icon={UserRound}>
          <FeatureCard
            icon={UserRound}
            title="真人口播 · 卡通分身"
            description="本机读表情，成片替换成卡通主播"
            isActive={activeFeature === "avatar"}
            onClick={() => handleFeatureClick("avatar")}
          />
          <FeatureCard
            icon={AudioLines}
            title="文字转语音"
            description="把文案直接变成电影旁白"
            isActive={activeFeature === "tts"}
            onClick={() => handleFeatureClick("tts")}
          />
        </FeatureSection>

        <FeatureSection title="字幕" icon={Subtitles}>
          <FeatureCard
            icon={Subtitles}
            title="自动字幕"
            description="按成片音频自动生成字幕轨"
            isActive={activeFeature === "captions"}
            onClick={() => handleFeatureClick("captions")}
          />
        </FeatureSection>

        <div className="pt-2 border-t border-border">
          <Text type="supporting" color="secondary" display="block" justify="center" className="text-[11px] leading-relaxed">
            剪辑以 AI 对话为主：在右侧用一句话修改，时间线只用来核对结果。
          </Text>
        </div>
      </div>
    </div>
  );
};

export default AIGenTab;
