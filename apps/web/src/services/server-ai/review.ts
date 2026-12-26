import type {
  CreateMediaReviewItemInput,
  MediaReviewItemDTO,
  MediaReviewListResponse,
  MediaReviewTargetType,
  UpdateMediaReviewItemInput,
} from "@openreel/plugin-sdk";
import { apiRequest } from "./api";

export function listMediaReviewItems(
  targetType: MediaReviewTargetType,
  targetId: string,
  round?: number,
): Promise<MediaReviewListResponse> {
  const params = new URLSearchParams({ targetType, targetId });
  if (round !== undefined && round >= 1) params.set("round", String(Math.floor(round)));
  return apiRequest<MediaReviewListResponse>(`/review/items?${params.toString()}`);
}

export function createMediaReviewItem(
  input: CreateMediaReviewItemInput,
): Promise<MediaReviewItemDTO> {
  return apiRequest<MediaReviewItemDTO>("/review/items", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateMediaReviewItem(
  id: string,
  patch: UpdateMediaReviewItemInput,
): Promise<MediaReviewItemDTO> {
  return apiRequest<MediaReviewItemDTO>(`/review/items/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteMediaReviewItem(id: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(`/review/items/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function markAllReviewItemsFixed(input: {
  targetType: MediaReviewTargetType;
  targetId: string;
  round?: number;
}): Promise<{ updated: number }> {
  return apiRequest<{ updated: number }>("/review/mark-fixed", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
