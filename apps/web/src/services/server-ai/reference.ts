import type { VideogenPlan } from "@openreel/plugin-sdk";
import { apiRequest } from "./api";

export interface RemixFidelityReport {
  score: number;
  shotCountDelta: number;
  avgDurationDeltaRatio: number;
  hookAligned: boolean;
  ctaAligned: boolean;
  issues: string[];
}

export type RemixPlanWithFidelity = VideogenPlan & { fidelity?: RemixFidelityReport };

export interface ReferenceRhythmBeat {
  index: number;
  startSec: number;
  durationSec: number;
  role: string;
  beat: string;
  camera?: string;
  tension: number;
}

export interface ReferenceCameraMove {
  atSec?: number;
  move: string;
  purpose?: string;
}

export interface ReferenceAnalysis {
  id: string;
  title: string;
  summary: string;
  hook: string;
  pacing: "fast" | "medium" | "slow";
  rhythm: ReferenceRhythmBeat[];
  cameraMoves: ReferenceCameraMove[];
  retentionTricks: string[];
  /** 可复刻公式：钩子 → 结构 → 节奏 → 声音 → CTA 的一句话模板。 */
  replicationFormula?: string;
  transcript?: string;
  transcriptSegments?: Array<{ startSec: number; endSec: number; text: string }>;
  contactSheetPath?: string;
  keyframePaths?: string[];
  tags: string[];
  sourceKind: "text" | "video";
  sourceRef?: string;
  durationSec?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AnalyzeReferenceRequest {
  title?: string;
  text?: string;
  videoPath?: string;
  tags?: string[];
}

export interface RemixRequest {
  analysisId: string;
  topic: string;
  title?: string;
  sceneCount?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:5";
}

export async function listReferenceAnalyses(query?: string): Promise<ReferenceAnalysis[]> {
  const q = query?.trim();
  const payload = await apiRequest<{ ok: boolean; items: ReferenceAnalysis[] }>(
    `/reference/analyses${q ? `?q=${encodeURIComponent(q)}` : ""}`,
  );
  return Array.isArray(payload?.items) ? payload.items : [];
}

export async function analyzeReference(input: AnalyzeReferenceRequest): Promise<ReferenceAnalysis> {
  return apiRequest<ReferenceAnalysis>("/reference/analyses", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deleteReferenceAnalysis(id: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/reference/analyses/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function remixReferencePlan(input: RemixRequest): Promise<RemixPlanWithFidelity> {
  return apiRequest<RemixPlanWithFidelity>("/reference/remix/plan", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function remixReferenceJob(input: RemixRequest): Promise<{ plan: RemixPlanWithFidelity; job: { id: string } }> {
  return apiRequest<{ plan: RemixPlanWithFidelity; job: { id: string } }>("/reference/remix/jobs", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
