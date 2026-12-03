import type { JSX } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftIconButton as IconButton } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { X, Undo2, Plus, History, Sparkles, Settings } from "@/icons/lucide-compat";
import { useChatStore } from "../../../stores/chat-store";
import { useProjectStore } from "../../../stores/project-store";
import { useSettingsStore } from "../../../stores/settings-store";
import { ChatMessage } from "./ChatMessage";
import { ChatComposer } from "./ChatComposer";
import { InlineConfirmCard } from "./InlineConfirmCard";
import { ChatErrorCard } from "./ChatErrorCard";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { EditSharingPanel } from "./EditSharingPanel";
import { useAIConnectionStore } from "../../../stores/ai-connection-store";
import { autoConnectServerModel } from "../../../services/agent/server-llm-transport";
import { useUIStore } from "../../../stores/ui-store";
import { ChatModeSwitch } from "./ChatModeSwitch";
import { AIStudioPanel } from "../ai-studio/AIStudioPanel";

const SUGGESTIONS: ReadonlyArray<string> = [
  "在前 3 秒添加一个写着“欢迎”的标题",
  "把第一个片段结尾裁掉 2 秒",
  "给开场片段添加淡入",
  "列出时间线上当前的所有内容",
];

function EmptyState({
  hasOpenProject,
}: {
  hasOpenProject: boolean;
}): JSX.Element {
  const send = useChatStore((s) => s.send);
  const connection = useAIConnectionStore();
  const openSettings = useSettingsStore((s) => s.openSettings);
  const serverMode = connection.mode === "server";
  const ready = serverMode
    ? !!connection.model.trim()
    : !!connection.baseUrl.trim() && !!connection.model.trim() && (!!connection.apiKey || connection.provider === "compatible");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  const connect = useCallback(async (): Promise<void> => {
    setConnecting(true);
    setConnectError(null);
    try {
      await autoConnectServerModel();
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : "无法自动连接 OpenCode Go 免费模型。");
    } finally {
      setConnecting(false);
    }
  }, []);

  // AI 模型自动选择：进入对话时直接使用服务器发现的 OpenCode Go 免费模型。
  useEffect(() => {
    if (!hasOpenProject || !serverMode || connection.model.trim()) return;
    void connect();
  }, [connect, connection.model, hasOpenProject, serverMode]);

  return (
    <div className="flex h-full flex-col items-center justify-center px-2 text-center">
      <div className="mb-3 grid h-10 w-10 place-items-center rounded-xl bg-accent-soft text-accent">
        <Sparkles size={18} />
      </div>
      <div className="text-[13px] font-medium text-fg">对话式剪辑</div>
      <Text type="supporting" color="secondary" className="mt-1 max-w-[14rem] text-[11px] leading-relaxed text-fg-muted">
        {hasOpenProject
          ? "用大白话描述剪辑需求，AI 会直接在你的时间线上执行。"
          : "打开或新建项目后，用大白话描述剪辑需求即可。"}
      </Text>
      {hasOpenProject && !ready && (
        <Button
          label={connecting ? "正在搜索免费模型…" : "连接模型"}
          variant="secondary"
          size="sm"
          isDisabled={connecting}
          onClick={() => { void connect(); }}
          className="mt-4"
        />
      )}
      {hasOpenProject && !ready && connectError && (
        <Text type="supporting" color="secondary" className="mt-2 max-w-[15rem] text-[10px] leading-relaxed text-status-error">
          {connectError}
        </Text>
      )}
      {hasOpenProject && !ready && connectError && (
        <button type="button" className="mt-1 text-[10px] text-accent underline" onClick={() => openSettings("ai-editor")}>
          手动设置模型
        </button>
      )}
      {ready && serverMode && (
        <Text type="supporting" color="secondary" className="mt-2 text-[10px] text-fg-muted">
          已自动连接 OpenCode Go 免费模型：{connection.model}
        </Text>
      )}
      {hasOpenProject && ready && (
        <div className="mt-4 w-full space-y-1.5">
          {SUGGESTIONS.map((s) => (
            <Button
              key={s}
              label={s}
              variant="ghost"
              size="sm"
              onClick={() => void send(s)}
              className="w-full rounded-md border border-border bg-bg-1/60 px-2.5 py-1.5 text-left text-[11px] text-fg-2 transition-colors hover:border-accent/50 hover:bg-hover hover:text-fg"
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ChatPanel({
  onClose,
}: {
  onClose?: () => void;
}): JSX.Element {
  const chatMode = useUIStore((s) => s.chatMode);
  if (chatMode === "studio") {
    // AI 工作室模式：对话直接驱动服务器生成视频（opencode2 大模型 + FFmpeg 渲染）。
    return <AIStudioPanel onClose={onClose} />;
  }
  return <EditChatPanel onClose={onClose} />;
}

function EditChatPanel({
  onClose,
}: {
  onClose?: () => void;
}): JSX.Element {
  const messages = useChatStore((s) => s.messages);
  const status = useChatStore((s) => s.status);
  const error = useChatStore((s) => s.error);
  const pendingConfirm = useChatStore((s) => s.pendingConfirm);
  const lastTurnCommitted = useChatStore((s) => s.lastTurnCommitted);
  const usage = useChatStore((s) => s.usage);
  const undoLastTurn = useChatStore((s) => s.undoLastTurn);
  const newChat = useChatStore((s) => s.newChat);
  const clearError = useChatStore((s) => s.clearError);
  const setProjectContext = useChatStore((s) => s.setProjectContext);
  const hasOpenProject = useProjectStore((s) => s.hasOpenProject);
  const projectId = useProjectStore((s) => (s.hasOpenProject ? s.project.id : null));
  const openSettings = useSettingsStore((s) => s.openSettings);

  const totalTokens = usage.inputTokens + usage.outputTokens;
  const tokenLabel =
    totalTokens >= 1000
      ? `${(totalTokens / 1000).toFixed(1)}k`
      : `${totalTokens}`;

  const busy = status === "running" || status === "awaiting_confirm";
  const scrollRef = useRef<HTMLDivElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pendingConfirm, error]);

  useEffect(() => {
    setProjectContext(projectId);
  }, [projectId, setProjectContext]);

  return (
    <div className="relative flex h-full flex-col bg-bg-1">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <ChatModeSwitch />
        {totalTokens > 0 && (
          <span
            title={`输入 ${usage.inputTokens} · 输出 ${usage.outputTokens}`}
            className="shrink-0 rounded bg-bg-2 px-1.5 py-0.5 text-[10px] tabular-nums text-fg-muted"
          >
            {tokenLabel} tok
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <IconButton
            label="AI 设置"
            icon={<Settings size={14} aria-hidden />}
            size="sm"
            variant="ghost"
            onClick={() => openSettings("ai-editor")}
            className="grid h-7 w-7 place-items-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg"
          />
          {lastTurnCommitted && (
            <IconButton
              label="撤销上一轮 AI 操作"
              icon={<Undo2 size={14} aria-hidden />}
              size="sm"
              variant="ghost"
              onClick={() => void undoLastTurn()}
              className="grid h-7 w-7 place-items-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg"
            />
          )}
          <IconButton
            label="对话历史"
            icon={<History size={14} aria-hidden />}
            size="sm"
            variant={historyOpen ? "secondary" : "ghost"}
            onClick={() => setHistoryOpen((open) => !open)}
            isDisabled={busy}
            aria-pressed={historyOpen}
            className="grid h-7 w-7 place-items-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          />
          <Button
            label="新对话"
            size="sm"
            variant="secondary"
            onClick={() => {
              newChat();
              setHistoryOpen(false);
            }}
            isDisabled={busy || messages.length === 0}
            className="h-7 shrink-0 px-2 text-[10px]"
          >
            <Plus size={12} aria-hidden />
          </Button>
          {onClose && (
            <IconButton
              label="关闭"
              icon={<X size={14} aria-hidden />}
              size="sm"
              variant="ghost"
              onClick={onClose}
              className="grid h-7 w-7 place-items-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg"
            />
          )}
        </div>
      </header>
      <div className="max-h-[40%] shrink-0 overflow-y-auto">
        <EditSharingPanel disabled={busy} />
      </div>

      {historyOpen && (
        <ChatHistoryPanel
          projectId={projectId}
          onClose={() => setHistoryOpen(false)}
        />
      )}

      <div
        ref={scrollRef}
        role="log"
        aria-label="AI 对话与剪辑结果"
        aria-live="polite"
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3"
      >
        {messages.length === 0 ? (
          <EmptyState hasOpenProject={hasOpenProject} />
        ) : (
          messages.map((m, index) => (
            <ChatMessage
              key={m.id}
              message={m}
              pending={busy && index === messages.length - 1 && m.role === "assistant"}
            />
          ))
        )}

        {pendingConfirm && <InlineConfirmCard call={pendingConfirm.call} />}

        {error && (
          <ChatErrorCard
            error={error}
            onDismiss={clearError}
            onOpenSettings={openSettings}
            onNewChat={() => {
              newChat();
              setHistoryOpen(false);
            }}
          />
        )}
      </div>

      <ChatComposer />
    </div>
  );
}

export default ChatPanel;
