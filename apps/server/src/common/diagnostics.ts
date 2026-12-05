export type DiagnosticLevel = "info" | "warn" | "error";

export interface DiagnosticEvent {
  level: DiagnosticLevel;
  code: string;
  message: string;
  stage?: string;
  ts: string;
  detail?: unknown;
}

export function diag(
  level: DiagnosticLevel,
  code: string,
  message: string,
  stage?: string,
  detail?: unknown,
): DiagnosticEvent {
  return { level, code, message, stage, ts: new Date().toISOString(), detail };
}

export function summarizeDiagnostics(events: DiagnosticEvent[]): {
  ok: boolean;
  errors: DiagnosticEvent[];
  warnings: DiagnosticEvent[];
} {
  const errors = events.filter((e) => e.level === "error");
  const warnings = events.filter((e) => e.level === "warn");
  return { ok: errors.length === 0, errors, warnings };
}
