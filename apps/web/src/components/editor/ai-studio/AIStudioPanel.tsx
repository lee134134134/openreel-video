import { useCallback, useEffect, useState, type JSX } from "react";
import { useUIStore } from "../../../stores/ui-store";
import { Plus, Sparkles, X, AudioLines, Loader2, Film, Clock } from "@/icons/lucide-compat";

import {
  ToolcraftIconButton as IconButton,
  ToolcraftPopover,
  ToolcraftSwitchControl,
} from "@openreel/ui";
import {
  BUILTIN_SKILLS,
  SKILL_CATEGORIES,
  SKILL_WORKFLOWS,
  skillsForCategory,
  type SkillCategory,
  type SkillDefinition,
} from "@openreel/plugin-sdk";
import { ChatModeSwitch } from "../chat/ChatModeSwitch";
import { useProjectStore } from "../../../stores/project-store";
import { useServerChatStore } from "../../../stores/server-chat-store";
import { useSkillsStore } from "../../../stores/skills-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { ServerUnreachableBanner } from "./ServerUnreachableBanner";
import { ServerChatThread } from "./ServerChatThread";
import { ServerChatComposer } from "./ServerChatComposer";
import { TextToSpeechPanel } from "../inspector/TextToSpeechPanel";
import { useTtsJobs } from "../inspector/hooks/useTtsJobs";
import { DigitalHumanStudioPanel } from "./DigitalHumanStudioPanel";
import { ReferenceLibraryPanel } from "./ReferenceLibraryPanel";
import { TaskCenterPanel } from "./TaskCenterPanel";
import { createAgentSession } from "../../../services/server-ai/agents";
import type { TtsTaskTarget, UnifiedTask } from "../../../services/server-ai/tasks";
import { toast } from "../../../stores/notification-store";

type StudioTab = "video" | "audio" | "remix";
type StudioSurface = "video" | "article" | "presenter" | "remix";
type VideoMode = "real" | "digital-human";

/** Which skill category the active studio surface consumes. */
const SKILL_CATEGORY_BY_SURFACE: Record<StudioSurface, SkillCategory> = {
  video: "video",
  article: "tts",
  presenter: "oral",
  remix: "general",
};

/** Server-side workflow each surface routes through (skills/skill-routing.json). */
const WORKFLOW_BY_SURFACE: Record<StudioSurface, string> = {
  video: "video-script",
  article: "tts",
  presenter: "oral-presenter",
  remix: "remix",
};

const STUDIO_TABS: ReadonlyArray<{ id: StudioTab; label: string; icon: JSX.Element }> = [
  { id: "video", label: "视频生成", icon: <Sparkles size={12} aria-hidden /> },
  { id: "audio", label: "音频生成", icon: <AudioLines size={12} aria-hidden /> },
  { id: "remix", label: "爆款视频复刻", icon: <Film size={12} aria-hidden /> },
];

export function AIStudioPanel({ onClose }: { onClose?: () => void }): JSX.Element {
  const [tab, setTab] = useState<StudioTab>("video");
  const [videoMode, setVideoMode] = useState<VideoMode>("real");
  const [showTasks, setShowTasks] = useState(false);
  const [sessionNonces, setSessionNonces] = useState<Record<StudioSurface, number>>({
    video: 0,
    article: 0,
    presenter: 0,
    remix: 0,
  });
  const health = useServerChatStore((state) => state.health);
  const checking = useServerChatStore((state) => state.checkingHealth);
  const checkHealth = useServerChatStore((state) => state.checkHealth);
  const startNewChat = useServerChatStore((state) => state.startNewChat);
  const customSkills = useSkillsStore((state) => state.customSkills);
  const enabled = useSkillsStore((state) => state.enabled);
  const toggleSkill = useSkillsStore((state) => state.toggleSkill);
  const sending = useServerChatStore((state) => state.sending);
  const loadJobs = useVideogenJobsStore((state) => state.loadJobs);
  const loadJob = useVideogenJobsStore((state) => state.loadJob);
  const resetJobs = useVideogenJobsStore((state) => state.resetJobs);
  const startNewConversation = useVideogenJobsStore((state) => state.startNewConversation);
  const projectId = useProjectStore((state) => state.project.id);
  const [focusedVideoJobId, setFocusedVideoJobId] = useState<string | undefined>();
  const [focusedVideoSceneIndex, setFocusedVideoSceneIndex] = useState<number | undefined>();
  const [focusedTtsJobId, setFocusedTtsJobId] = useState<string | undefined>();
  const [focusedTtsTarget, setFocusedTtsTarget] = useState<TtsTaskTarget | undefined>();
  const syncProject = useServerChatStore((state) => state.syncProject);
  const { activeJobs } = useTtsJobs();
  const activeTts = activeJobs[0];

  useEffect(() => {
    syncProject(projectId);
    resetJobs();
    void checkHealth().then((result) => { if (result.ok) void loadJobs(projectId); });
  }, [projectId, syncProject, resetJobs, checkHealth, loadJobs]);

  // Sleep/wake or a background tab can leave the SSE stream and timers stale.
  // Refresh the server-owned job list as soon as the page is visible again.
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState !== "visible") return;
      void checkHealth().then((result) => { if (result.ok) void loadJobs(projectId); });
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [projectId, checkHealth, loadJobs]);

  const archivedCount = useServerChatStore((state) =>
    state.projectId ? (state.archivedByProject[state.projectId]?.length ?? 0) : 0,
  );
  const restoreArchivedChat = useServerChatStore((state) => state.restoreArchivedChat);
  const hasDraftContent = useServerChatStore((state) =>
    state.messages.length > 0 || state.plans.length > 0 || Boolean(state.sessionId),
  );

  const handleNewCreation = useCallback(async (): Promise<boolean> => {
    if (hasDraftContent) {
      const confirmed = window.confirm("开始新对话会将当前对话存入本项目的历史草稿，可随时恢复。继续吗？");
      if (!confirmed) return false;
    }
    const { archived } = startNewChat();
    startNewConversation();
    toast.success("已新建对话", archived ? "当前对话已存入历史草稿，可使用“恢复上次”找回。" : "可以直接输入新需求。");
    try {
      const session = await createAgentSession("新创作");
      useServerChatStore.setState({ sessionId: session.id });
    } catch {
      // A fresh session is optional — the next turn creates one automatically.
    }
    return true;
  }, [startNewConversation, startNewChat, hasDraftContent]);

  const bumpSessionNonce = useCallback((target: StudioSurface) => {
    setSessionNonces((prev) => ({ ...prev, [target]: prev[target] + 1 }));
  }, []);

  const activeSurface: StudioSurface = tab === "video"
    ? videoMode === "digital-human" ? "presenter" : "video"
    : tab === "audio" ? "article" : "remix";

  /** 顶层只保留三个入口；视频/数字人是视频入口内的模式。 */
  const handleActiveTabNew = useCallback(async () => {
    const target = activeSurface;
    if (target === "video") {
      const created = await handleNewCreation();
      if (created) bumpSessionNonce("video");
      return;
    }
    if (target === "article") {
      bumpSessionNonce("article");
      return;
    }
    bumpSessionNonce(target);
    const label = target === "presenter" ? "数字人视频" : "爆款复刻";
    toast.success(`已新建${label}页面`, "当前页内容已清空，可开始新的内容生成。");
  }, [activeSurface, handleNewCreation, bumpSessionNonce]);

  const handleRestoreArchived = useCallback(() => {
    const restored = restoreArchivedChat(0);
    if (restored) {
      toast.success("已恢复上次对话", "当前草稿已与历史草稿互换。");
    } else {
      toast.info("没有可恢复的历史对话");
    }
  }, [restoreArchivedChat]);

  const handleOpenTask = useCallback(async (task: UnifiedTask) => {
    if (!task.projectId || task.projectId !== projectId) {
      toast.warning("无法定位任务", "任务不属于当前项目，已拒绝跨项目打开。");
      return;
    }
    if (task.domain === "videogen") {
      try {
        await loadJob(task.id, projectId);
        setFocusedVideoJobId(task.id);
        setFocusedVideoSceneIndex(task.target?.type === "videogen-scene" ? task.target.sceneIndex : undefined);
        setFocusedTtsJobId(undefined);
        setFocusedTtsTarget(undefined);
        setVideoMode("real");
        setTab("video");
        setShowTasks(false);
      } catch (error) {
        toast.error("无法定位视频任务", error instanceof Error ? error.message : "读取任务失败");
      }
      return;
    }
    if (task.domain === "tts") {
      setFocusedVideoJobId(undefined);
      setFocusedTtsJobId(task.id);
      setFocusedTtsTarget(task.target?.type === "tts-segment" ? task.target : undefined);
      setTab("audio");
      setShowTasks(false);
    }
    if (task.domain === "render" && task.target?.type === "render-job") {
      setShowTasks(false);
      const url = `${window.location.origin}/api/render/jobs/${encodeURIComponent(task.target.jobId)}`;
      window.open(url, "_blank", "noopener,noreferrer");
      toast.info("已打开渲染任务详情", `creativeTaskId: ${task.creativeTaskId ?? "—"}`);
      return;
    }
    if (task.domain === "publish" && task.target?.type === "publish-record") {
      setShowTasks(false);
      useUIStore.getState().openModal("publishCenter");
      toast.info("已打开发布中心", `已定位发布记录 ${task.target.recordId}（creativeTaskId: ${task.creativeTaskId ?? "—"}；记录级高亮待后续接入）。`);
    }
  }, [loadJob, projectId]);

  const skillCategory = SKILL_CATEGORY_BY_SURFACE[activeSurface];
  const categoryInfo = SKILL_CATEGORIES.find((entry) => entry.id === skillCategory);
  const routeSkillIds = SKILL_WORKFLOWS.find((workflow) => workflow.id === WORKFLOW_BY_SURFACE[activeSurface])?.skills ?? [];
  const autoSkillIds = new Set(routeSkillIds);
  const availableSkills = [
    ...skillsForCategory(skillCategory, customSkills),
    ...(skillCategory === "general" ? [] : skillsForCategory("general", customSkills)),
  ];
  const routedSkills = routeSkillIds
    .map((id) => BUILTIN_SKILLS.find((skill) => skill.id === id))
    .filter((skill): skill is SkillDefinition => Boolean(skill));
  const listedIds = new Set(routedSkills.map((skill) => skill.id));
  const displaySkills = [
    ...routedSkills,
    ...availableSkills.filter((skill) => !listedIds.has(skill.id)),
  ];
  const anySkillEnabled = enabled[skillCategory].length > 0 || enabled.general.length > 0;

  const connectionState = checking
    ? "checking"
    : health?.ok === false
      ? "offline"
      : health?.ready === false || health?.status === "degraded"
        ? "degraded"
        : health?.ok
          ? "ready"
          : "unknown";
  const connectionTitle = checking
    ? "正在检查服务状态"
    : health?.ok === false
      ? `无法连接服务器${health?.message ? `：${health.message}` : ""}`
      : health?.ready === false || health?.status === "degraded"
        ? `服务已连接，但部分能力不可用：${(health?.capabilities ?? [])
            .filter((c) => c.state !== "ready" && c.state !== "unknown")
            .map((c) => c.id)
            .join("、") || "请查看健康状态"}`
        : health?.ok
          ? "服务已连接"
          : "服务状态未知";
  const connectionClass =
    connectionState === "checking"
      ? "bg-status-warning"
      : connectionState === "offline"
        ? "bg-status-error"
        : connectionState === "degraded"
          ? "bg-status-warning"
          : connectionState === "ready"
            ? "bg-status-success"
            : "bg-fg-muted";

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-1">
      <header className="flex shrink-0 items-center gap-1.5 border-b border-border px-2.5 py-2">
        <ChatModeSwitch />
        <span className={`ml-1 h-2 w-2 shrink-0 rounded-full ${connectionClass}`} title={connectionTitle} aria-label={connectionTitle} />
        <div className="ml-auto flex items-center gap-0.5">
          <ToolcraftPopover
            label="附加技能"
            placement="below"
            alignment="end"
            width={286}
            content={
              <div className="max-h-[340px] overflow-y-auto p-3">
                <div className="mb-1 text-[12px] font-semibold text-fg">
                  附加技能 · {categoryInfo?.label ?? "通用"}
                </div>
                <p className="mb-2 text-[11px] leading-relaxed text-fg-muted">
                  {categoryInfo?.description} AI FDE Hub 必需技能由服务端按工作流自动加载（总控 → 领域技能 → 门禁），这里的开关只控制额外追加的自定义提示词，不影响必需路由。
                </p>
                <div className="space-y-2">
                  {displaySkills.map((skill) => {
                    const autoLoaded = skill.origin === "project" && autoSkillIds.has(skill.id);
                    return (
                      <ToolcraftSwitchControl
                        key={skill.id}
                        label={`${skill.name}${autoLoaded ? " · 自动加载" : skill.category === "general" && skillCategory !== "general" ? "（通用）" : ""}`}
                        description={skill.description}
                        checked={autoLoaded || enabled[skill.category].includes(skill.id)}
                        disabled={autoLoaded}
                        onCheckedChange={() => toggleSkill(skill.category, skill.id)}
                      />
                    );
                  })}
                  {displaySkills.length === 0 && (
                    <p className="text-[11px] text-fg-muted">该分类还没有技能。</p>
                  )}
                </div>
              </div>
            }
          >
            <IconButton
              label="附加技能"
              icon={<Sparkles size={14} aria-hidden />}
              size="sm"
              variant={anySkillEnabled ? "primary" : "ghost"}
            />
          </ToolcraftPopover>
          <IconButton
            label={showTasks ? "返回创作" : "任务中心"}
            icon={<Clock size={14} aria-hidden />}
            size="sm"
            variant={showTasks ? "primary" : "ghost"}
            onClick={() => setShowTasks((v) => !v)}
          />
          {archivedCount > 0 && !showTasks && (
            <IconButton
              label={`恢复上次对话（${archivedCount}）`}
              icon={<Film size={14} aria-hidden />}
              size="sm"
              variant="ghost"
              isDisabled={sending}
              onClick={handleRestoreArchived}
            />
          )}
          {onClose && <IconButton label="关闭" icon={<X size={14} aria-hidden />} size="sm" variant="ghost" onClick={onClose} />}
        </div>
      </header>
      {!showTasks && (
      <div className="shrink-0 border-b border-border/70 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-[10px] bg-bg-2/60 p-0.5">
            {STUDIO_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
            onClick={() => {
              setFocusedVideoJobId(undefined);
              setFocusedTtsJobId(undefined);
              setTab(item.id);
            }}
                aria-pressed={tab === item.id}
                className={`inline-flex min-w-0 flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[8px] px-1.5 py-1.5 text-[10.5px] font-medium tracking-[-0.01em] transition-all duration-150 ${
                  tab === item.id
                    ? "bg-bg-elev text-fg shadow-[0_1px_2px_rgba(0,0,0,0.10),inset_0_0_0_1px_rgba(0,0,0,0.04)]"
                    : "text-fg-3 hover:text-fg-2"
                }`}
              >
                {item.icon}<span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            title={`新建${STUDIO_TABS.find((item) => item.id === tab)?.label ?? ""}页面`}
            disabled={tab === "video" && sending}
            onClick={() => void handleActiveTabNew()}
            className="inline-flex shrink-0 items-center justify-center gap-0.5 rounded-[8px] border border-primary/40 bg-primary/10 px-2 py-1.5 text-[10.5px] font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus size={11} aria-hidden />
            新增
          </button>
        </div>
      </div>
      )}
          {!showTasks && tab !== "audio" && activeTts && (
        <button
          type="button"
          onClick={() => setTab("audio")}
          className="mx-2.5 mt-1.5 flex shrink-0 items-center gap-1.5 rounded-md border border-accent/30 bg-accent-soft px-2 py-1 text-left text-[10px] text-accent"
        >
          <Loader2 size={11} className="shrink-0 animate-spin" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            配音{activeTts.status === "queued" ? "排队中" : "进行中"} · {activeTts.progress == null ? "进度未知" : `${Math.round(activeTts.progress * 100)}%`}
            {activeTts.chunkTotal ? `（${activeTts.chunkDone ?? 0}/${activeTts.chunkTotal} 段）` : ""}
            {activeTts.etaSec ? ` · 预计剩余 ${Math.max(1, Math.round(activeTts.etaSec / 60))} 分钟` : ""}
          </span>
          <span className="shrink-0">查看</span>
        </button>
      )}
      <ServerUnreachableBanner />
      {showTasks ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <TaskCenterPanel
            onOpenTask={(task) => { void handleOpenTask(task); }}
            onOpenPublish={() => {
              setShowTasks(false);
              useUIStore.getState().openModal("publishCenter");
              toast.info("已打开发布中心", "仅打开发布记录入口，具体记录定位待后续接入。");
            }}
          />
        </div>
      ) : (
        <>
          {tab === "video" && (
            <>
              <div className="shrink-0 border-b border-border/70 px-3 py-2">
                <div className="flex gap-1 rounded-lg bg-bg-2/60 p-1" role="group" aria-label="视频生成模式">
                  <button
                    type="button"
                    aria-pressed={videoMode === "real"}
                    onClick={() => setVideoMode("real")}
                    className={`flex-1 rounded-md px-2 py-1.5 text-[11px] ${videoMode === "real" ? "bg-bg-elev text-fg shadow-sm" : "text-fg-muted hover:text-fg"}`}
                  >
                    真实视频
                  </button>
                  <button
                    type="button"
                    aria-pressed={videoMode === "digital-human"}
                    onClick={() => setVideoMode("digital-human")}
                    className={`flex-1 rounded-md px-2 py-1.5 text-[11px] ${videoMode === "digital-human" ? "bg-bg-elev text-fg shadow-sm" : "text-fg-muted hover:text-fg"}`}
                  >
                    数字人视频
                  </button>
                </div>
              </div>
              {videoMode === "real" ? (
                <>
                  <ServerChatThread
                    key={`thread-${sessionNonces.video}`}
                    focusedJobId={focusedVideoJobId}
                    focusedSceneIndex={focusedVideoSceneIndex}
                  />
                  <ServerChatComposer key={`composer-${sessionNonces.video}`} />
                </>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <p className="shrink-0 px-3 py-1.5 text-[10px] text-fg-muted">
                    当前使用现有数字人/PPT 工作流；HTML 幻灯片渲染与视频导出尚未实现。
                  </p>
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <DigitalHumanStudioPanel newSessionNonce={sessionNonces.presenter} />
                  </div>
                </div>
              )}
            </>
          )}
          {tab === "audio" && (
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
              <TextToSpeechPanel
                newSessionNonce={sessionNonces.article}
                focusedJobId={focusedTtsJobId}
                focusedTarget={focusedTtsTarget}
              />
            </div>
          )}
          {tab === "remix" && <div className="min-h-0 flex-1 overflow-hidden"><ReferenceLibraryPanel key={sessionNonces.remix} /></div>}
        </>
      )}
    </div>
  );
}

export default AIStudioPanel;
