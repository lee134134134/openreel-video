import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { LlmChatMessage, VideogenJobDTO, VideogenPlan } from "@openreel/plugin-sdk";
import {
  getServerUrl,
  setServerUrl as saveServerUrl,
  testServerConnection,
  describeConnectionError,
  ServerApiError,
  type ServerHealth,
} from "../services/server-ai/api";
import { streamAgentEvents } from "../services/server-ai/sse";
import { useVideogenJobsStore } from "./videogen-jobs-store";
import { useSkillsStore } from "./skills-store";

export interface ServerChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
}

export interface PlanArtifact {
  id: string;
  plan: VideogenPlan;
  createdAt: number;
}

export interface ServerChatError {
  message: string;
  status?: number;
}

/** A finished video the user wants the AI to revise next. */
export interface VideoQuote {
  jobId: string;
  title: string;
}

export interface ProjectConversation {
  sessionId: string | null;
  messages: ServerChatMessage[];
  plans: PlanArtifact[];
  lastAccessedAt?: number;
  archivedAt?: number;
}

const MAX_STORED_MESSAGES = 200;
const MAX_STORED_PLANS = 50;
const MAX_STORED_CONVERSATIONS = 12;
const MAX_ARCHIVED_PER_PROJECT = 5;

interface ServerChatState {
  serverUrl: string;
  model: string;
  health: ServerHealth | null;
  checkingHealth: boolean;
  sessionId: string | null;
  messages: ServerChatMessage[];
  plans: PlanArtifact[];
  sending: boolean;
  thinking: string | null;
  error: ServerChatError | null;
  quote: VideoQuote | null;
  projectId: string | null;
  conversations: Record<string, ProjectConversation>;
  archivedByProject: Record<string, ProjectConversation[]>;
  setQuote: (quote: VideoQuote | null) => void;
  syncProject: (projectId: string) => void;
  setServerUrl: (url: string) => void;
  setModel: (model: string) => void;
  checkHealth: () => Promise<ServerHealth>;
  send: (text: string) => Promise<void>;
  stop: () => void;
  retryLast: () => Promise<void>;
  clearError: () => void;
  clearChat: () => void;
  /** Archive current conversation (if any) and start a fresh draft. */
  startNewChat: () => { archived: boolean };
  restoreArchivedChat: (index?: number) => boolean;
  chatRevision: number;
  updatePlan: (artifactId: string, plan: VideogenPlan) => void;
  /** Add a plan produced outside the agent loop (e.g. article adaptation). */
  addPlan: (plan: VideogenPlan) => string;
}

let activeRequest: AbortController | null = null;

export const useServerChatStore = create<ServerChatState>()(
  persist(
    (set, get) => ({
      serverUrl: getServerUrl(),
      model: "",
      health: null,
      checkingHealth: false,
      sessionId: null,
      chatRevision: 0,
      messages: [],
      plans: [],
      sending: false,
      thinking: null,
      error: null,
      quote: null,
      projectId: null,
      conversations: {},
      archivedByProject: {},

      setQuote: (quote) => set({ quote }),
      syncProject: (projectId) => {
        if (get().projectId === projectId) return;
        activeRequest?.abort();
        activeRequest = null;
        set((state) => {
          const currentId = state.projectId;
          const conversations: Record<string, ProjectConversation> = { ...state.conversations };

          if (currentId !== null) {
            conversations[currentId] = {
              sessionId: state.sessionId,
              messages: state.messages.slice(-MAX_STORED_MESSAGES),
              plans: state.plans.slice(-MAX_STORED_PLANS),
              lastAccessedAt: Date.now(),
            };
          }

          const target = conversations[projectId] ?? {
            sessionId: null,
            messages: [],
            plans: [],
          };

          conversations[projectId] = {
            ...target,
            lastAccessedAt: Date.now(),
          };

          return {
            projectId,
            sessionId: target.sessionId,
            messages: target.messages,
            plans: target.plans,
            sending: false,
            thinking: null,
            error: null,
            quote: null,
            conversations: trimConversations(conversations, MAX_STORED_CONVERSATIONS),
          };
        });
      },

      setServerUrl: (url) => {
        const serverUrl = saveServerUrl(url);
        set({ serverUrl, health: null, error: null });
      },
      setModel: (model) => set({ model }),
      checkHealth: async () => {
        set({ checkingHealth: true });
        const health = await testServerConnection();
        set({ checkingHealth: false, health });
        return health;
      },
      send: async (text) => {
        const quote = get().quote;
        const message = quote
          ? `请修改电影成片《${quote.title}》（任务 id: ${quote.jobId}）。\n我的修改要求：${text.trim()}`
          : text.trim();
        if (!message || get().sending) return;
        activeRequest?.abort();
        const controller = new AbortController();
        activeRequest = controller;
        const history = historyFromMessages(get().messages);
        const assistantId = makeId("assistant");
        set((state) => ({
          messages: [
            ...state.messages,
            { id: makeId("user"), role: "user", content: message, createdAt: Date.now() },
            { id: assistantId, role: "assistant", content: "", createdAt: Date.now() },
          ],
          sending: true,
          thinking: "正在思考",
          error: null,
          quote: null,
        }));
        try {
          const stream = streamAgentEvents({
            sessionId: get().sessionId ?? undefined,
            message,
            history,
            model: get().model || undefined,
            skills: useSkillsStore.getState().activeSkillInputs("video"),
            projectId: get().projectId ?? undefined,
          }, controller.signal);
          for await (const event of stream) {
            if (event.type === "session") set({ sessionId: event.sessionId });
            if (event.type === "status") {
              set({ thinking: event.status === "done" || event.status === "idle" ? null : event.tool ? `正在执行 ${event.tool}` : "正在思考" });
            }
            if (event.type === "message") appendAssistant(assistantId, event.content, set);
            if (event.type === "tool_result" && (event.name === "propose_videogen_plan" || event.name === "revise_videogen_plan" || event.name === "adapt_article_to_video")) {
              const plan = findPlan(event.result);
              if (plan) {
                set((state) => ({ plans: [...state.plans, { id: makeId("plan"), plan, createdAt: Date.now() }] }));
              }
            }
            if (event.type === "tool_result" && event.name === "create_videogen_job") {
              // Keep the freshly created render in the thread immediately; it
              // also survives a refresh through the project-scoped job list.
              const job = findVideogenJob(event.result);
              if (job) {
                useVideogenJobsStore.getState().upsertJob(job);
                useVideogenJobsStore.getState().subscribe(job.id);
              }
            }
            if (event.type === "error") throw new Error(event.message);
          }
          set((state) => ({
            sending: false,
            thinking: null,
            messages: state.messages.map((item) => item.id === assistantId && !item.content
              ? { ...item, content: "已完成。你可以在下方继续调整创作需求。" }
              : item),
          }));
        } catch (error) {
          if (controller.signal.aborted) return;
          const status = error instanceof ServerApiError ? error.status : undefined;
          set((state) => ({
            sending: false,
            thinking: null,
            error: {
              status,
              message: status === 401 ? "服务器未配置模型密钥(401)" : describeConnectionError(error),
            },
            messages: state.messages.filter((item) => item.id !== assistantId || item.content.length > 0),
          }));
        } finally {
          if (activeRequest === controller) activeRequest = null;
        }
      },
      stop: () => {
        activeRequest?.abort();
        activeRequest = null;
        set({ sending: false, thinking: null });
      },
      retryLast: async () => {
        const last = [...get().messages].reverse().find((item) => item.role === "user");
        if (last) await get().send(last.content);
      },
      clearError: () => set({ error: null }),
      clearChat: () => {
        activeRequest?.abort();
        set((state) => {
          const conversations = { ...state.conversations };
          if (state.projectId !== null) {
            delete conversations[state.projectId];
          }
          return {
            messages: [],
            plans: [],
            sessionId: null,
            sending: false,
            thinking: null,
            error: null,
            quote: null,
            conversations,
          };
        });
      },
      startNewChat: () => {
        activeRequest?.abort();
        let archived = false;
        set((state) => {
          const conversations = { ...state.conversations };
          const archivedByProject = { ...state.archivedByProject };
          const hasContent = state.messages.length > 0 || state.plans.length > 0 || Boolean(state.sessionId);
          if (state.projectId !== null) {
            if (hasContent) {
              const current: ProjectConversation = {
                sessionId: state.sessionId,
                messages: state.messages.slice(-MAX_STORED_MESSAGES),
                plans: state.plans.slice(-MAX_STORED_PLANS),
                lastAccessedAt: Date.now(),
                archivedAt: Date.now(),
              };
              const prev = archivedByProject[state.projectId] ?? [];
              archivedByProject[state.projectId] = [current, ...prev].slice(0, MAX_ARCHIVED_PER_PROJECT);
              archived = true;
            }
            delete conversations[state.projectId];
          }
          return {
            messages: [],
            plans: [],
            sessionId: null,
            sending: false,
            thinking: null,
            error: null,
            quote: null,
            conversations,
            archivedByProject,
            chatRevision: state.chatRevision + 1,
          };
        });
        return { archived };
      },
      restoreArchivedChat: (index = 0) => {
        let restored = false;
        set((state) => {
          if (state.projectId === null) return state;
          const archivedByProject = { ...state.archivedByProject };
          const list = [...(archivedByProject[state.projectId] ?? [])];
          const target = list[index];
          if (!target) return state;
          // Save current draft before restoring, if it has content.
          const hasContent = state.messages.length > 0 || state.plans.length > 0 || Boolean(state.sessionId);
          if (hasContent) {
            list[index] = {
              sessionId: state.sessionId,
              messages: state.messages.slice(-MAX_STORED_MESSAGES),
              plans: state.plans.slice(-MAX_STORED_PLANS),
              lastAccessedAt: Date.now(),
              archivedAt: Date.now(),
            };
          } else {
            list.splice(index, 1);
          }
          archivedByProject[state.projectId] = list.slice(0, MAX_ARCHIVED_PER_PROJECT);
          restored = true;
          return {
            sessionId: target.sessionId,
            messages: target.messages,
            plans: target.plans,
            sending: false,
            thinking: null,
            error: null,
            quote: null,
            archivedByProject,
            chatRevision: state.chatRevision + 1,
          };
        });
        return restored;
      },
      updatePlan: (artifactId, plan) => set((state) => ({
        plans: state.plans.map((artifact) => artifact.id === artifactId ? { ...artifact, plan } : artifact),
      })),
      addPlan: (plan) => {
        const id = makeId("plan");
        set((state) => ({
          plans: [...state.plans.slice(-(MAX_STORED_PLANS - 1)), { id, plan, createdAt: Date.now() }],
        }));
        return id;
      },
    }),
    {
      name: "openreel-server-chat",
      // Persist the active conversation plus a capped map of per-project
      // conversations so switching back to a previous project restores its chat.
      partialize: (state) => {
        const conversations: Record<string, ProjectConversation> = {};
        for (const [projectId, conversation] of Object.entries(state.conversations)) {
          conversations[projectId] = {
            sessionId: conversation.sessionId,
            messages: conversation.messages.slice(-MAX_STORED_MESSAGES),
            plans: conversation.plans.slice(-MAX_STORED_PLANS),
            lastAccessedAt: conversation.lastAccessedAt,
          };
        }
        const archivedByProject: Record<string, ProjectConversation[]> = {};
        for (const [projectId, list] of Object.entries(state.archivedByProject ?? {})) {
          archivedByProject[projectId] = (list ?? []).slice(0, MAX_ARCHIVED_PER_PROJECT).map((conversation) => ({
            sessionId: conversation.sessionId,
            messages: conversation.messages.slice(-MAX_STORED_MESSAGES),
            plans: conversation.plans.slice(-MAX_STORED_PLANS),
            lastAccessedAt: conversation.lastAccessedAt,
            archivedAt: conversation.archivedAt,
          }));
        }
        return {
          serverUrl: state.serverUrl,
          model: state.model,
          projectId: state.projectId,
          sessionId: state.sessionId,
          messages: state.messages.slice(-MAX_STORED_MESSAGES),
          plans: state.plans.slice(-MAX_STORED_PLANS),
          conversations: trimConversations(conversations, MAX_STORED_CONVERSATIONS),
          archivedByProject,
        };
      },
    },
  ),
);

function historyFromMessages(messages: ServerChatMessage[]): LlmChatMessage[] {
  return messages.filter((item) => item.content.trim()).slice(-20).map((item) => ({
    role: item.role,
    content: item.content,
  }));
}

function appendAssistant(
  id: string,
  content: string,
  set: (updater: (state: ServerChatState) => Partial<ServerChatState>) => void,
): void {
  set((state) => ({
    messages: state.messages.map((item) => item.id === id ? { ...item, content: item.content + content } : item),
  }));
}

function findPlan(value: unknown): VideogenPlan | null {
  if (!value || typeof value !== "object") return null;
  if (isPlan(value)) return value;
  if ("plan" in value) return findPlan(value.plan);
  if ("result" in value) return findPlan(value.result);
  return null;
}

function isPlan(value: object): value is VideogenPlan {
  return "scenes" in value && Array.isArray(value.scenes) && "options" in value && typeof value.options === "object";
}

function findVideogenJob(value: unknown): VideogenJobDTO | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id === "string" && typeof record.state === "string" && record.plan) {
    return value as VideogenJobDTO;
  }
  if ("job" in record) return findVideogenJob(record.job);
  if ("result" in record) return findVideogenJob(record.result);
  return null;
}

function makeId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

function trimConversations(
  conversations: Record<string, ProjectConversation>,
  max: number,
): Record<string, ProjectConversation> {
  const entries = Object.entries(conversations);
  if (entries.length <= max) {
    return Object.fromEntries(entries);
  }
  const sorted = entries.sort((a, b) => (b[1].lastAccessedAt ?? 0) - (a[1].lastAccessedAt ?? 0));
  return Object.fromEntries(sorted.slice(0, max));
}
