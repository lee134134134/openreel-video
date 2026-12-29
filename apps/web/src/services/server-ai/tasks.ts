import { apiRequest } from "./api";

export type UnifiedTaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type TaskDomain = "videogen" | "render" | "publish" | "tts" | string;

export interface TtsTaskTarget {
  type: "tts-segment";
  segmentId: string;
  sourceRevision?: string;
  takeId?: string;
}

export interface PublishRecordTaskTarget {
  type: "publish-record";
  recordId: string;
}

export interface VideogenSceneTaskTarget {
  type: "videogen-scene";
  jobId: string;
  sceneIndex: number;
}

export interface RenderJobTaskTarget {
  type: "render-job";
  jobId: string;
}

export type TaskTarget = TtsTaskTarget | PublishRecordTaskTarget | VideogenSceneTaskTarget | RenderJobTaskTarget;

export interface UnifiedTask {
  id: string;
  /** Stable derived cross-workflow locator (deterministic from domain + id). */
  creativeTaskId?: string;
  domain: TaskDomain;
  kind: string;
  state: UnifiedTaskStatus;
  status: UnifiedTaskStatus;
  sourceStatus: string;
  progress: number | null;
  stage?: string;
  title: string;
  projectId?: string;
  target?: TaskTarget;
  detailUrl: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  availableActions: string[];
}

export interface TasksResponse {
  items: UnifiedTask[];
  nextCursor: string | null;
}

export async function listTasks(params?: {
  domain?: string;
  status?: string;
  projectId?: string;
  limit?: number;
  cursor?: string;
}): Promise<TasksResponse> {
  const search = new URLSearchParams();
  if (params?.domain) search.set("domain", params.domain);
  if (params?.status) search.set("status", params.status);
  if (params?.projectId) search.set("projectId", params.projectId);
  if (params?.limit) search.set("limit", String(params.limit));
  if (params?.cursor) search.set("cursor", params.cursor);
  const qs = search.toString();
  const res = await apiRequest<TasksResponse | UnifiedTask[]>(`/tasks${qs ? `?${qs}` : ""}`);
  if (Array.isArray(res)) return { items: res as UnifiedTask[], nextCursor: null };
  return res;
}
