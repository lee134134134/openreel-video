import { useCallback, useEffect, useState, type JSX } from "react";
import { Plus, Settings, Sparkles, X, AudioLines, Radio } from "@/icons/lucide-compat";

import {
  ToolcraftIconButton as IconButton,
  ToolcraftPopover,
  ToolcraftSwitchControl,
} from "@openreel/ui";
import { ChatModeSwitch } from "../chat/ChatModeSwitch";
import { useProjectStore } from "../../../stores/project-store";
import { useServerChatStore } from "../../../stores/server-chat-store";
import { useSettingsStore } from "../../../stores/settings-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { ServerUnreachableBanner } from "./ServerUnreachableBanner";
import { ServerChatThread } from "./ServerChatThread";
import { ServerChatComposer } from "./ServerChatComposer";
import { TextToSpeechPanel } from "../inspector/TextToSpeechPanel";
import { OralStudioPanel } from "./OralStudioPanel";
import { createAgentSession } from "../../../services/server-ai/agents";
import { toast } from "../../../stores/notification-store";

type StudioTab = "chat" | "tts" | "oral";

export function AIStudioPanel({ onClose }: { onClose?: () => void }): JSX.Element {
  const [tab, setTab] = useState<StudioTab>("chat");
  const health = useServerChatStore((state) => state.health);
  const checking = useServerChatStore((state) => state.checkingHealth);
  const checkHealth = useServerChatStore((state) => state.checkHealth);
  const startNewChat = useServerChatStore((state) => state.startNewChat);
  const skills = useServerChatStore((state) => state.skills);
  const toggleSkill = useServerChatStore((state) => state.toggleSkill);
  const sending = useServerChatStore((state) => state.sending);
  const loadJobs = useVideogenJobsStore((state) => state.loadJobs);
  const resetJobs = useVideogenJobsStore((state) => state.resetJobs);
  const openSettings = useSettingsStore((state) => state.openSettings);
  const projectId = useProjectStore((state) => state.project.id);
  const syncProject = useServerChatStore((state) => state.syncProject);

  useEffect(() => {
    syncProject(projectId);
    resetJobs();
    void checkHealth().then((result) => { if (result.ok) void loadJobs(projectId); });
  }, [projectId, syncProject, resetJobs, checkHealth, loadJobs]);

  const handleNewCreation = useCallback(async () => {
    startNewChat();
    resetJobs();
    toast.success("已开始新创作", "对话、分镜大纲与成片列表已清空，可以直接输入新需求。");
    try {
      const session = await createAgentSession("新创作");
      useServerChatStore.setState({ sessionId: session.id });
    } catch {
      // A fresh session is optional — the next turn creates one automatically.
    }
  }, [resetJobs, startNewChat]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-1">
      <header className="flex shrink-0 items-center gap-1.5 border-b border-border px-2.5 py-2">
        <ChatModeSwitch />
        <span className={`ml-1 h-2 w-2 shrink-0 rounded-full ${checking ? "bg-status-warning" : health?.ok ? "bg-status-success" : health?.ok === false ? "bg-status-error" : "bg-fg-muted"}`} title={health?.ok ? "已连接" : "无法连接服务器"} />
        <div className="ml-auto flex items-center gap-0.5">
          <ToolcraftPopover
            label="创作技能"
            placement="below"
            alignment="end"
            width={286}
            content={
              <div className="p-3">
                <div className="mb-2 text-[12px] font-semibold text-fg">创作技能</div>
                <p className="mb-2 text-[11px] leading-relaxed text-fg-muted">
                  技能会在分镜生成时自动加载，统一旁白语气与电影写实摄影风格。
                </p>
                <ToolcraftSwitchControl
                  label="电影导演 · 写实摄影（默认加载）"
                  description="自动设计镜头、光线与运镜，统一写实电影质感"
                  checked={skills.includes("director")}
                  onCheckedChange={() => toggleSkill("director")}
                />
              </div>
            }
          >
            <IconButton
              label="创作技能"
              icon={<Sparkles size={14} aria-hidden />}
              size="sm"
              variant={skills.length ? "primary" : "ghost"}
            />
          </ToolcraftPopover>
          <IconButton label="新创作" icon={<Plus size={14} aria-hidden />} size="sm" variant="ghost" isDisabled={sending} onClick={() => { void handleNewCreation(); }} />
          <IconButton label="服务器设置" icon={<Settings size={14} aria-hidden />} size="sm" variant="ghost" onClick={() => openSettings("server")} />
          {onClose && <IconButton label="关闭" icon={<X size={14} aria-hidden />} size="sm" variant="ghost" onClick={onClose} />}
        </div>
      </header>
      <div className="shrink-0 border-b border-border/70 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1 rounded-[10px] bg-bg-2/60 p-0.5">
          {([
            { id: "chat", label: "视频创作", icon: <Sparkles size={12} aria-hidden /> },
            { id: "tts", label: "文字转语音", icon: <AudioLines size={12} aria-hidden /> },
            { id: "oral", label: "口播", icon: <Radio size={12} aria-hidden /> },
          ] as const).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              aria-pressed={tab === item.id}
              className={`inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[8px] px-2 py-1.5 text-[11px] font-medium tracking-[-0.01em] transition-all duration-150 ${
                tab === item.id
                  ? "bg-bg-elev text-fg shadow-[0_1px_2px_rgba(0,0,0,0.10),inset_0_0_0_1px_rgba(0,0,0,0.04)]"
                  : "text-fg-3 hover:text-fg-2"
              }`}
            >
              {item.icon}<span className="truncate">{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      <ServerUnreachableBanner />
      {tab === "chat" && (<><ServerChatThread /><ServerChatComposer /></>)}
      {tab === "tts" && <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3"><TextToSpeechPanel /></div>}
      {tab === "oral" && <div className="min-h-0 flex-1 overflow-hidden"><OralStudioPanel /></div>}
    </div>
  );
}

export default AIStudioPanel;
