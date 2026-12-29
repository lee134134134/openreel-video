import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { VideogenJobDTO, VideogenPlan } from "@openreel/plugin-sdk";
import {
  createVideogenJob,
  getVideogenJob,
  listVideogenJobs,
  retryVideogenJob,
  cancelVideogenJob,
  subscribeVideogenEvents,
  updateVideogenScene,
  regenerateVideogenScene,
  reviewVideogenScene,
  composeReviewedVideogenScenes,
  type VideogenJobEvent,
} from "../services/server-ai/agents";
import { useProjectStore } from "./project-store";

interface VideogenJobsState {
  jobs: Record<string, VideogenJobDTO>;
  planIds: Record<string, string>;
  projectPlanIds: Record<string, Record<string, string>>;
  jobsCreatedAfterByProject: Record<string, number>;
  errors: Record<string, string>;
  starting: boolean;
  resetJobs: () => void;
  startNewConversation: () => void;
  loadJobs: (projectId?: string) => Promise<void>;
  loadJob: (jobId: string, projectId: string) => Promise<VideogenJobDTO>;
  startJob: (plan: VideogenPlan, planArtifactId?: string) => Promise<VideogenJobDTO>;
  retryJob: (jobId: string) => Promise<void>;
  cancelJob: (jobId: string) => Promise<void>;
  updateScene: (jobId: string, sceneIndex: number, patch: Record<string, unknown>) => Promise<void>;
  regenerateScene: (jobId: string, sceneIndex: number, patch?: Record<string, unknown>) => Promise<void>;
  reviewScene: (jobId: string, sceneIndex: number, status: "pending" | "approved" | "rejected", notes?: string) => Promise<void>;
  composeReviewedScenes: (jobId: string) => Promise<void>;
  dismissJob: (jobId: string) => void;
  subscribe: (jobId: string) => void;
  upsertJob: (job: VideogenJobDTO) => void;
}

const subscriptions = new Map<string, () => void>();
const MAX_PROJECT_PLAN_IDS = 50;

export const useVideogenJobsStore = create<VideogenJobsState>()(
  persist(
    (set, get) => ({
      jobs: {},
      planIds: {},
      projectPlanIds: {},
      jobsCreatedAfterByProject: {},
      errors: {},
      starting: false,

      resetJobs: () => {
        subscriptions.forEach((unsubscribe) => unsubscribe());
        subscriptions.clear();
        const projectId = useProjectStore.getState().project?.id ?? null;
        set((state) => ({
          jobs: {},
          planIds: projectId ? state.projectPlanIds[projectId] ?? {} : {},
          errors: {},
          starting: false,
        }));
      },
      startNewConversation: () => {
        subscriptions.forEach((unsubscribe) => unsubscribe());
        subscriptions.clear();
        const projectId = useProjectStore.getState().project?.id;
        set((state) => ({
          jobs: {},
          planIds: projectId ? state.projectPlanIds[projectId] ?? {} : {},
          errors: {},
          starting: false,
          jobsCreatedAfterByProject: projectId
            ? { ...state.jobsCreatedAfterByProject, [projectId]: Date.now() }
            : state.jobsCreatedAfterByProject,
        }));
      },
      loadJobs: async (projectId) => {
        try {
          const jobs = await listVideogenJobs(projectId);
          set({ jobs: Object.fromEntries(jobs.map((job) => [job.id, job])) });
          jobs.filter(isActive).forEach((job) => get().subscribe(job.id));
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, list: errorMessage(error) } }));
        }
      },
      loadJob: async (jobId, projectId) => {
        try {
          const job = await getVideogenJob(jobId);
          if (job.projectId !== projectId) {
            throw new Error("任务不属于当前项目，已拒绝打开。");
          }
          set((state) => ({
            jobs: { ...state.jobs, [job.id]: job },
            errors: omit(state.errors, job.id),
          }));
          if (isActive(job)) get().subscribe(job.id);
          return job;
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
          throw error;
        }
      },
      startJob: async (plan, planArtifactId) => {
        set({ starting: true });
        try {
          const projectId = useProjectStore.getState().project?.id;
          const job = await createVideogenJob(plan, undefined, projectId);
          set((state) => {
            const nextPlanIds = planArtifactId
              ? { ...state.planIds, [job.id]: planArtifactId }
              : state.planIds;
            return {
              starting: false,
              jobs: { ...state.jobs, [job.id]: job },
              planIds: nextPlanIds,
              projectPlanIds: projectId
                ? setProjectPlanIds(state.projectPlanIds, projectId, nextPlanIds)
                : state.projectPlanIds,
            };
          });
          get().subscribe(job.id);
          return job;
        } catch (error) {
          set({ starting: false });
          throw error;
        }
      },
      retryJob: async (jobId) => {
        try {
          const job = await retryVideogenJob(jobId);
          get().upsertJob(job);
          get().subscribe(jobId);
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      cancelJob: async (jobId) => {
        try {
          const job = await cancelVideogenJob(jobId);
          get().upsertJob(job);
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      updateScene: async (jobId, sceneIndex, patch) => {
        try {
          const job = await updateVideogenScene(jobId, sceneIndex, patch);
          get().upsertJob(job);
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      regenerateScene: async (jobId, sceneIndex, patch) => {
        try {
          const job = await regenerateVideogenScene(jobId, sceneIndex, patch);
          get().upsertJob(job);
          get().subscribe(jobId);
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      reviewScene: async (jobId, sceneIndex, status, notes) => {
        try {
          const job = await reviewVideogenScene(jobId, sceneIndex, status, notes);
          get().upsertJob(job);
          set((state) => ({ errors: omit(state.errors, jobId) }));
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      composeReviewedScenes: async (jobId) => {
        try {
          const job = await composeReviewedVideogenScenes(jobId);
          get().upsertJob(job);
          get().subscribe(jobId);
        } catch (error) {
          set((state) => ({ errors: { ...state.errors, [jobId]: errorMessage(error) } }));
        }
      },
      dismissJob: (jobId) => {
        subscriptions.get(jobId)?.();
        subscriptions.delete(jobId);
        set((state) => {
          const jobs = { ...state.jobs };
          const errors = { ...state.errors };
          const planIds = { ...state.planIds };
          delete jobs[jobId];
          delete errors[jobId];
          delete planIds[jobId];
          return {
            jobs,
            errors,
            planIds,
            projectPlanIds: removeJobFromProjectPlanIds(state.projectPlanIds, jobId),
          };
        });
      },
      subscribe: (jobId) => {
        if (subscriptions.has(jobId)) return;
        const unsubscribe = subscribeVideogenEvents(jobId, (event) => {
          void applyEvent(jobId, event, set, get);
        }, (error) => {
          // Keep the subscription: the stream keeps reconnecting and will
          // resume the task in place once the server is back.
          set((state) => ({ errors: { ...state.errors, [jobId]: error.message } }));
        });
        subscriptions.set(jobId, unsubscribe);
      },
      upsertJob: (job) => set((state) => ({ jobs: { ...state.jobs, [job.id]: job } })),
    }),
    {
      name: "openreel-videogen-planids",
      // Jobs are reloaded from the server; persist a per-project creation
      // cutoff so old results do not reappear in a newly started thread.
      partialize: (state) => ({
        projectPlanIds: trimProjectPlanIds(state.projectPlanIds, MAX_PROJECT_PLAN_IDS),
        jobsCreatedAfterByProject: Object.fromEntries(
          Object.entries(state.jobsCreatedAfterByProject).slice(-MAX_PROJECT_PLAN_IDS),
        ),
      }),
    },
  ),
);

export function isJobVisibleSince(job: VideogenJobDTO, createdAfter: number): boolean {
  if (!createdAfter) return true;
  const createdAt = Date.parse(job.createdAt);
  // Never let an old completed result leak into a new conversation just
  // because a legacy row has a missing or malformed timestamp. Live jobs are
  // different: they must remain visible after refresh so their SSE stream and
  // resume/retry controls are reachable.
  if (job.state === "queued" || job.state === "running" || job.state === "draft" || job.state === "awaiting_scene_review") return true;
  if (Number.isFinite(createdAt) && createdAt >= createdAfter) return true;

  const updatedAt = Date.parse(job.updatedAt);
  return (job.state === "failed" || job.state === "cancelled") &&
    Number.isFinite(updatedAt) &&
    updatedAt >= createdAfter;
}

async function applyEvent(
  jobId: string,
  event: VideogenJobEvent,
  set: (updater: (state: VideogenJobsState) => Partial<VideogenJobsState>) => void,
  get: () => VideogenJobsState,
): Promise<void> {
  if (event.job) {
    get().upsertJob(event.job);
    return;
  }
  let current = get().jobs[jobId];
  if (!current) {
    try { current = await getVideogenJob(jobId); } catch { return; }
  }
  const patch = { ...event };
  delete patch.job;
  delete patch.jobId;
  set((state) => ({
    jobs: { ...state.jobs, [jobId]: { ...current, ...patch, id: jobId, updatedAt: new Date().toISOString() } },
    // Any event proves the stream is alive again: clear the reconnect warning.
    errors: omit(state.errors, jobId),
  }));
}

function isActive(job: VideogenJobDTO): boolean {
  return job.state === "queued" || job.state === "running" || job.state === "draft";
}

function omit(values: Record<string, string>, key: string): Record<string, string> {
  const next = { ...values };
  delete next[key];
  return next;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "视频渲染请求失败";
}

function trimProjectPlanIds(
  map: Record<string, Record<string, string>>,
  max: number,
): Record<string, Record<string, string>> {
  const keys = Object.keys(map);
  if (keys.length <= max) return map;
  const trimmed: Record<string, Record<string, string>> = {};
  for (let i = keys.length - max; i < keys.length; i++) {
    trimmed[keys[i]] = map[keys[i]];
  }
  return trimmed;
}

function setProjectPlanIds(
  map: Record<string, Record<string, string>>,
  projectId: string,
  planIds: Record<string, string>,
): Record<string, Record<string, string>> {
  const next = { ...map };
  delete next[projectId];
  next[projectId] = planIds;
  return trimProjectPlanIds(next, MAX_PROJECT_PLAN_IDS);
}

function removeJobFromProjectPlanIds(
  map: Record<string, Record<string, string>>,
  jobId: string,
): Record<string, Record<string, string>> {
  const next = { ...map };
  for (const projectId of Object.keys(next)) {
    if (jobId in next[projectId]) {
      const projectPlanIds = { ...next[projectId] };
      delete projectPlanIds[jobId];
      next[projectId] = projectPlanIds;
      break;
    }
  }
  return next;
}
