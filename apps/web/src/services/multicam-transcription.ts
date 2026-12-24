import type { MulticamTranscriptSegment } from "@openreel/core";
import { audioBufferToWhisperSamples } from "../utils/whisper-audio";
import type { WhisperModelKey } from "../workers/whisper-models";
import { getWhisperWorkerClient, type WhisperChunk } from "../workers/whisper-client";

export function whisperChunksToMulticamTranscript(
  chunks: readonly WhisperChunk[],
): MulticamTranscriptSegment[] {
  return chunks.flatMap((chunk) => {
    const text = chunk.text.trim();
    if (!text) return [];
    const start = Math.max(0, chunk.timestamp[0] ?? 0);
    const end = Math.max(start, chunk.timestamp[1] ?? start + 3);
    return [{ startMs: Math.round(start * 1_000), endMs: Math.round(end * 1_000), text }];
  });
}

export async function transcribeMulticamChannels(
  buffers: ReadonlyMap<string, AudioBuffer>,
  options: {
    model?: WhisperModelKey;
    language?: string;
    onStatus?: (angleId: string, message: string) => void;
  } = {},
): Promise<Record<string, MulticamTranscriptSegment[]>> {
  // Share the single Whisper worker/model across multicam and caption
  // analyses; the client keeps it warm and releases it after 120s idle.
  const client = getWhisperWorkerClient();
  const transcripts: Record<string, MulticamTranscriptSegment[]> = {};
  for (const [angleId, buffer] of buffers) {
    options.onStatus?.(angleId, "正在加载本地 Whisper 模型…");
    const result = await client.request({
      type: "transcribe",
      audio: audioBufferToWhisperSamples(buffer),
      model: options.model ?? "fast",
      language: options.language,
      onProgress: (event) => {
        if (event.type === "model-progress") {
          const progress = Number(event.progress ?? 0);
          options.onStatus?.(
            angleId,
            `正在加载本地 Whisper 模型 · ${Math.round((progress > 1 ? progress / 100 : progress) * 100)}%`,
          );
        } else if (event.type === "transcription-progress") {
          options.onStatus?.(angleId, "正在本地转写…");
        }
      },
    });
    transcripts[angleId] = whisperChunksToMulticamTranscript(result.chunks ?? []);
  }
  return transcripts;
}
