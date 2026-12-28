import React from "react";
import { Clapperboard, ChevronRight } from "@/icons/lucide-compat";
import { ToolcraftClickableCard as ClickableCard } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { useUIStore } from "../../stores/ui-store";
import { toast } from "../../stores/notification-store";

export const AIGenTab: React.FC<{ onOpenSubtitles: () => void }> = ({ onOpenSubtitles }) => {
  const openMovieStudio = () => {
    useUIStore.getState().setChatMode("studio");
    useUIStore.getState().setPanelVisible("agentChat", true);
    toast.success("已打开 AI 工作室", "可继续规划分镜、生成成片或制作口播。");
  };

  return (
    <div className="flex-1 w-full overflow-y-auto">
      <div className="min-w-0 space-y-3 p-3">
        <ClickableCard
          label="开始视频创作"
          onClick={openMovieStudio}
          padding={0}
          className="group w-full min-w-0 rounded-xl border border-accent/20 bg-accent-soft/35 transition-all duration-150 hover:border-accent/40 hover:bg-accent-soft/55"
        >
          <div className="flex w-full items-center gap-3 px-3 py-3.5 text-left">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent text-white shadow-sm transition-transform duration-150 group-hover:scale-[1.03]">
              <Clapperboard size={18} aria-hidden />
            </div>
            <div className="min-w-0 flex-1">
              <Text type="label" weight="semibold" display="block" className="text-[13px] leading-4 text-fg">
                开始视频创作
              </Text>
              <Text type="supporting" color="secondary" display="block" className="mt-1 text-[11px] leading-4 text-fg-3">
                打开 AI 工作室：规划分镜、生成成片或继续已有创作
              </Text>
            </div>
            <ChevronRight
              size={16}
              aria-hidden
              className="shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5"
            />
          </div>
        </ClickableCard>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onOpenSubtitles}
            className="flex min-h-10 items-center justify-between gap-2 rounded-lg border border-border/60 bg-bg-1/70 px-3 text-left text-[11px] font-medium text-fg-2 transition-colors hover:bg-bg-2 hover:text-fg"
            title="打开项目字幕工作区（项目级字幕）"
          >
            <span>项目字幕</span>
            <ChevronRight size={13} aria-hidden className="shrink-0 text-fg-3" />
          </button>
          <button
            type="button"
            onClick={openMovieStudio}
            className="flex min-h-10 items-center justify-between gap-2 rounded-lg border border-border/60 bg-bg-1/70 px-3 text-left text-[11px] font-medium text-fg-2 transition-colors hover:bg-bg-2 hover:text-fg"
            title="打开 AI 工作室；在工作室内选择“数字人视频”或“文章转语音”"
          >
            <span>数字人/配音</span>
            <ChevronRight size={13} aria-hidden className="shrink-0 text-fg-3" />
          </button>
        </div>
      </div>
    </div>
  );
};

export default AIGenTab;
