/**
 * Filtergraph compilation helpers.
 * Centralizes ffmpeg filter_complex construction for local render/export.
 */
export {
  buildAssembleArgs,
  buildTranscodeArgs,
  collectSubtitleSpans,
  escapeDrawtext,
  motionZoomPan,
  type AssembleArgsInput,
  type AssembleSegment,
  type SegmentMotion,
  type SubtitleRenderMode,
  type TranscodeArgsInput,
} from "./args";

export interface FiltergraphCompileResult {
  args: string[];
  filterComplex?: string;
  subtitleMode: "drawtext" | "ass" | "none";
}

/** Compile a render job into ffmpeg args/filtergraph with explicit mode. */
export function compileFiltergraph(input: {
  assemble: import("./args").AssembleArgsInput;
}): FiltergraphCompileResult {
  const { buildAssembleArgs } = require("./args") as typeof import("./args");
  const args = buildAssembleArgs(input.assemble);
  const idx = args.indexOf("-filter_complex");
  return {
    args,
    filterComplex: idx >= 0 ? args[idx + 1] : undefined,
    subtitleMode: input.assemble.subtitleMode ?? "drawtext",
  };
}
