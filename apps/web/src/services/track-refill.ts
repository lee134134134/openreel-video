import { useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";

export interface SubtitleRefillSegment {
  text: string;
  startTime: number;
  endTime: number;
  style?: {
    fontFamily?: string;
    fontSize?: number;
    color?: string;
    backgroundColor?: string;
    position?: "top" | "center" | "bottom";
  };
}

export interface VoiceoverRefillInput {
  blob: Blob;
  filename?: string;
  startTime?: number;
  trackName?: string;
}

/** E3: 回填字幕轨道 - 将字幕片段插入/创建字幕轨。 */
export async function refillSubtitleTrack(
  segments: SubtitleRefillSegment[],
): Promise<{ success: boolean; count: number; error?: string }> {
  const store = useProjectStore.getState();
  if (!segments.length) return { success: false, count: 0, error: "没有可回填的字幕片段" };

  let count = 0;
  for (const seg of segments) {
    const text = seg.text?.trim();
    if (!text) continue;
    const startTime = Math.max(0, seg.startTime);
    const endTime = Math.max(startTime + 0.1, seg.endTime);
    try {
      await store.addSubtitle(
        {
          id: crypto.randomUUID(),
          text,
          startTime,
          endTime,
          style: {
            fontFamily: seg.style?.fontFamily ?? "Arial",
            fontSize: seg.style?.fontSize ?? 24,
            color: seg.style?.color ?? "#ffffff",
            backgroundColor: seg.style?.backgroundColor ?? "rgba(0,0,0,0.7)",
            position: seg.style?.position ?? "bottom",
          },
        } as any,
      );
      count++;
    } catch (err) {
      console.warn("[track-refill] subtitle insert failed", err);
    }
  }

  return count > 0
    ? { success: true, count }
    : { success: false, count: 0, error: "字幕回填失败" };
}

/** E3: 回填配音轨道 - 导入音频并插入配音/音频轨。 */
export async function refillVoiceoverTrack(
  input: VoiceoverRefillInput,
): Promise<{ success: boolean; mediaId?: string; clipId?: string; error?: string }> {
  const store = useProjectStore.getState();
  const beforeIds = new Set(store.project.mediaLibrary.items.map((i) => i.id));
  const ext = input.blob.type.includes("wav") ? "wav" : input.blob.type.includes("mpeg") ? "mp3" : "webm";
  const file = new File([input.blob], input.filename ?? `voiceover-${Date.now()}.${ext}`, {
    type: input.blob.type || "audio/wav",
    lastModified: Date.now(),
  });

  const imported = await store.importMedia(file);
  if (!imported.success) {
    return { success: false, error: imported.error?.message ?? "配音导入失败" };
  }

  const mediaItem = useProjectStore.getState().project.mediaLibrary.items.find((i) => !beforeIds.has(i.id));
  if (!mediaItem) return { success: false, error: "未找到导入的配音素材" };

  let voiceTrack = useProjectStore.getState().project.timeline.tracks.find(
    (t) => !t.locked && (t.role === "dialogue" || t.name === (input.trackName ?? "配音")),
  );
  if (!voiceTrack) {
    const created = await useProjectStore.getState().addTrack("audio", 0, {
      role: "dialogue",
      name: input.trackName ?? "配音",
    } as any);
    if (!created.success) return { success: false, error: created.error?.message ?? "创建配音轨道失败" };
    voiceTrack = useProjectStore.getState().project.timeline.tracks.find((t) => t.role === "dialogue");
  }
  if (!voiceTrack) return { success: false, error: "未找到配音轨道" };

  const startTime = input.startTime ?? useTimelineStore.getState().playheadPosition ?? 0;
  const addResult = await useProjectStore.getState().addClip(voiceTrack.id, mediaItem.id, startTime);
  if (!addResult.success) {
    return { success: false, mediaId: mediaItem.id, error: addResult.error?.message ?? "配音回填失败" };
  }

  return { success: true, mediaId: mediaItem.id, clipId: (addResult as any).actionId };
}
