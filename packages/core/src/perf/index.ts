export {
  isPerfEnabled,
  setPerfEnabled,
  perfRecord,
  perfBegin,
  perfSpan,
  perfSpanAsync,
  perfSummary,
  resetPerf,
  exportPerfReport,
  exportPerfJson,
} from "./recorder";

export type { PerfSpanStats, PerfReport } from "./recorder";
