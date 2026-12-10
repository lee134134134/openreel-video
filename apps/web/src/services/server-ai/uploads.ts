import { apiRequest } from "./api";

/** Remove an uploads-table entry and its file (unsaved TTS drafts). */
export async function deleteUpload(id: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/uploads/${encodeURIComponent(id)}`, { method: "DELETE" });
}
