type LogLevel = "info" | "warn" | "error";

export interface StructuredLogEvent {
  level: LogLevel;
  scope: string;
  message: string;
  ts: string;
  data?: unknown;
}

function emit(event: StructuredLogEvent): void {
  const line = `[${event.ts}] [${event.level.toUpperCase()}] [${event.scope}] ${event.message}`;
  const fn = event.level === "error" ? console.error : event.level === "warn" ? console.warn : console.log;
  if (event.data !== undefined) fn(line, event.data);
  else fn(line);
}

function log(level: LogLevel, scope: string, message: string, data?: unknown): void {
  emit({ level, scope, message, ts: new Date().toISOString(), data });
}

export const appLogger = {
  info: (scope: string, message: string, data?: unknown) => log("info", scope, message, data),
  warn: (scope: string, message: string, data?: unknown) => log("warn", scope, message, data),
  error: (scope: string, message: string, data?: unknown) => log("error", scope, message, data),
};
