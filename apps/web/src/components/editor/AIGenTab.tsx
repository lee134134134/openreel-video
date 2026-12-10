import React from "react";
import { Clapperboard, ChevronRight } from "@/icons/lucide-compat";
import { ToolcraftClickableCard as ClickableCard } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { useUIStore } from "../../stores/ui-store";
import { toast } from "../../stores/notification-store";

export const AIGenTab: React.FC = () => {
  const openMovieStudio = () => {
    useUIStore.getState().setChatMode("studio");
    useUIStore.getState().setPanelVisible("agentChat", true);
    toast.success("在右侧 AI 工作室开机", "写清题材、时长、主角与画面风格，AI 会先给分镜，再生成写实电影成片。");
  };

  return (
    <div className="flex-1 w-full overflow-y-auto">
      <div className="min-w-0 space-y-2.5 p-2.5">
        <div className="flex items-center gap-2 px-0.5">
          <div className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent ring-1 ring-accent/15">
            <Clapperboard size={14} aria-hidden />
          </div>
          <div className="min-w-0">
            <Text as="h2" type="label" weight="bold" display="block" className="text-[13px] leading-4 tracking-[-0.01em]">
              AI 电影工作台
            </Text>
            <Text type="supporting" color="secondary" display="block" className="text-[10px] leading-3">
              生成成片 · 对话剪辑
            </Text>
          </div>
        </div>

        <ClickableCard
          label="AI 电影成片"
          onClick={openMovieStudio}
          padding={0}
          className="group w-full min-w-0 rounded-xl border border-border/60 bg-bg-1/70 transition-all duration-150 hover:border-border hover:bg-bg-2"
          title="电影级写实画面、电影运镜与旁白"
        >
          <div className="flex w-full items-center gap-2.5 px-2.5 py-3 text-left">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] bg-accent-soft text-accent ring-1 ring-accent/15 transition-transform duration-150 group-hover:scale-[1.03]">
              <Clapperboard size={17} aria-hidden />
            </div>
            <div className="min-w-0 flex-1">
              <Text type="label" weight="semibold" display="block" className="text-[12px] leading-4 tracking-[-0.01em] text-fg">
                AI 电影成片
              </Text>
              <Text type="supporting" color="secondary" display="block" className="mt-0.5 text-[10.5px] leading-3 text-fg-3">
                电影级写实画面、运镜与旁白
              </Text>
            </div>
            <ChevronRight
              size={14}
              aria-hidden
              className="shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5"
            />
          </div>
        </ClickableCard>

        <p className="px-1 pt-0.5 text-[10px] leading-3 text-fg-3">
          自动字幕已移至「字幕」页签；文字转语音与口播在右侧「AI 工作室」。
        </p>
      </div>
    </div>
  );
};

export default AIGenTab;
