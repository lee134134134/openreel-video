import type {
  GenerateVideogenPlanArgs,
  PluginManifest,
  PublishConnectorDTO,
  PublishRecord,
  PublishStatus,
  SkillInput,
  VideogenAspectRatio,
  VideogenJobDTO,
  VideogenPlan,
  VideogenScriptResult,
} from "@openreel/plugin-sdk";
import { apiRequest, getServerUrl } from "./api";

export interface ServerPlugin {
  manifest: PluginManifest;
  enabled: boolean;
  credentials?: Record<string, unknown>;
}

export interface UploadDTO {
  id: string;
  filename: string;
  url: string;
}

export interface PublishParams {
  connectorId: string;
  projectId?: string;
  title: string;
  description: string;
  tags?: string[];
  privacy?: "public" | "private" | "unlisted" | "draft";
  videoPath?: string;
  uploadId?: string;
  videogenJobId?: string;
  qualityGateJobId?: string;
  startTimeISO?: string;
  /** User explicitly confirmed the third-party publish (needed for manual-confirm platforms). */
  manualConfirm?: boolean;
}

export type VideogenJobEvent = Partial<VideogenJobDTO> & {
  jobId?: string;
  job?: VideogenJobDTO;
};

export function createAgentSession(title?: string): Promise<{ id: string }> {
  return apiRequest<{ id: string }>("/agent/session", jsonPost({ title }));
}

export function postVideogenPlan(input: {
  brief: string;
  sceneCount?: number;
  aspectRatio?: VideogenAspectRatio;
  styleHint?: string;
  language?: string;
}): Promise<VideogenPlan> {
  const body: GenerateVideogenPlanArgs = { sceneCount: 4, ...input };
  return apiRequest<VideogenPlan>("/videogen/plans", jsonPost(body));
}

export interface AdaptArticleInput {
  article: string;
  title?: string;
  targetDurationSec?: number;
  /** Target narration length in characters (~3,500 for 通用解说/图文). */
  narrationChars?: number;
  /** Speech share of the total runtime (0.88 = 说话占 88%). */
  speechRatio?: number;
  /** Narration style profile label. */
  narrationProfile?: string;
  sceneCount?: number;
  aspectRatio?: VideogenAspectRatio;
  styleHint?: string;
  language?: string;
  /** Ordered key images (upload URLs). One per scene = verbatim keyframes. */
  keyImages?: string[];
  /** 图片用途：auto 自动 / keyframe 逐镜关键帧 / reference 通用参考 / character 数字人角色参考 / style 画面风格参考 */
  keyImageMode?: "auto" | "keyframe" | "reference" | "character" | "style";
  /** Creative skills to follow while writing the screenplay/shot list. */
  skills?: SkillInput[];
}

/** Article → screenplay + shot list + locked prompts (server LLM, local fallback). */
export function adaptArticle(input: AdaptArticleInput): Promise<VideogenScriptResult> {
  return apiRequest<VideogenScriptResult>("/videogen/scripts", jsonPost(input));
}

export function createVideogenJob(
  plan: VideogenPlan,
  adapterId?: string,
  projectId?: string,
): Promise<VideogenJobDTO> {
  const body: { plan: VideogenPlan; adapterId?: string; projectId?: string } = { plan, adapterId };
  if (projectId) body.projectId = projectId;
  return apiRequest<VideogenJobDTO>("/videogen/jobs", jsonPost(body));
}

export function runVideogenJob(jobId: string): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/run`, jsonPost({}));
}

export function retryVideogenJob(jobId: string): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/retry`, jsonPost({}));
}

export function cancelVideogenJob(jobId: string): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/cancel`, jsonPost({}));
}

export function updateVideogenScene(
  jobId: string,
  sceneIndex: number,
  patch: Record<string, unknown>,
): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/scenes/${sceneIndex}`, jsonPost(patch));
}

export function regenerateVideogenScene(
  jobId: string,
  sceneIndex: number,
  patch?: Record<string, unknown>,
): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/scenes/${sceneIndex}/regenerate`, jsonPost(patch ?? {}));
}

export function reviewVideogenScene(
  jobId: string,
  sceneIndex: number,
  status: "pending" | "approved" | "rejected",
  notes?: string,
): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(
    `/videogen/jobs/${id(jobId)}/scenes/${sceneIndex}/review`,
    jsonPost({ status, notes }),
  );
}

export function composeReviewedVideogenScenes(jobId: string): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}/compose-reviewed`, jsonPost({}));
}

export function getVideogenJob(jobId: string): Promise<VideogenJobDTO> {
  return apiRequest<VideogenJobDTO>(`/videogen/jobs/${id(jobId)}`);
}

export function listVideogenJobs(projectId?: string): Promise<VideogenJobDTO[]> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return apiRequest<VideogenJobDTO[]>(`/videogen/jobs${query}`);
}

export function subscribeVideogenEvents(
  jobId: string,
  onEvent: (event: VideogenJobEvent) => void,
  onError?: (error: Error) => void,
): () => void {
  let source: EventSource | null = null;
  let stopped = false;
  let attempts = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (stopped) return;
    source = new EventSource(`${getServerUrl()}/api/videogen/jobs/${id(jobId)}/events`);
    source.onopen = () => { attempts = 0; };
    source.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as VideogenJobEvent;
        onEvent(event);
        const state = event.job?.state ?? event.state;
        if (state === "done" || state === "failed" || state === "cancelled") {
          stopped = true;
          source?.close();
        }
      } catch (error) {
        onError?.(error instanceof Error ? error : new Error("无法解析渲染事件"));
      }
    };
    source.onerror = () => {
      source?.close();
      if (stopped) return;
      // The server may be restarting: keep reconnecting with capped backoff.
      // The SSE endpoint replays the current job state on connect, so an open
      // editor recovers in place instead of losing the task on a page refresh.
      const delay = Math.min(15_000, 500 * 2 ** Math.min(attempts, 5));
      attempts += 1;
      if (attempts === 3) onError?.(new Error("渲染进度连接中断，正在自动重连"));
      retryTimer = setTimeout(connect, delay);
    };
  };
  connect();
  return () => {
    stopped = true;
    source?.close();
    if (retryTimer) clearTimeout(retryTimer);
  };
}

export function getConnectors(): Promise<PublishConnectorDTO[]> {
  return apiRequest<PublishConnectorDTO[]>("/publish/connectors");
}

export function saveCredentials(
  connectorId: string,
  values: Record<string, unknown>,
): Promise<void> {
  return apiRequest<void>(`/publish/credentials/${id(connectorId)}`, {
    method: "PUT",
    body: JSON.stringify(values),
    headers: { "Content-Type": "application/json" },
  });
}

export async function startOAuth(connectorId: string): Promise<string> {
  const result = await apiRequest<{ url?: string; authorizeUrl?: string }>(
    `/publish/oauth/${id(connectorId)}/authorize`,
    jsonPost({}),
  );
  const url = result.url ?? result.authorizeUrl;
  if (!url) throw new Error("服务器未返回授权地址");
  window.open(url, "_blank", "noopener,noreferrer");
  return url;
}

export function publish(params: PublishParams): Promise<PublishRecord> {
  return apiRequest<PublishRecord>("/publish", jsonPost(params));
}

export function listRecords(): Promise<PublishRecord[]> {
  return apiRequest<PublishRecord[]>("/publish/records");
}

export function getRecordStatus(recordId: string): Promise<PublishStatus> {
  return apiRequest<PublishStatus>(`/publish/records/${id(recordId)}/status`);
}

export function confirmPublishRecord(recordId: string): Promise<PublishRecord> {
  return apiRequest<PublishRecord>(`/publish/records/${id(recordId)}/confirm`, jsonPost({}));
}

export function cancelPublishRecord(recordId: string): Promise<PublishRecord> {
  return apiRequest<PublishRecord>(`/publish/records/${id(recordId)}/cancel`, jsonPost({}));
}

export function listPlugins(): Promise<ServerPlugin[]> {
  return apiRequest<ServerPlugin[]>("/plugins");
}

export function setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
  return apiRequest<void>(`/plugins/${id(pluginId)}/${enabled ? "enable" : "disable"}`, jsonPost({}));
}

export function savePluginCredentials(
  pluginId: string,
  values: Record<string, unknown>,
): Promise<void> {
  return apiRequest<void>(`/plugins/${id(pluginId)}/credentials`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(values),
  });
}

export function listUploads(): Promise<UploadDTO[]> {
  return apiRequest<UploadDTO[]>("/uploads");
}

export function uploadSourceFile(file: File): Promise<UploadDTO> {
  const body = new FormData();
  body.append("file", file);
  return apiRequest<UploadDTO>("/uploads", { method: "POST", body });
}

/** Describe an uploaded image with the server's vision free model. */
export function describeImage(url: string): Promise<{ description: string; model?: string }> {
  return apiRequest<{ description: string; model?: string }>("/llm/vision", jsonPost({ url }));
}

function jsonPost(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function id(value: string): string {
  return encodeURIComponent(value);
}
