import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

type LogLevel = "info" | "warn" | "error";

let logFilePath: string | null = null;

function ensureLogFile(): string {
  if (logFilePath) return logFilePath;
  const dir = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(dir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  logFilePath = path.join(dir, `openreel-${date}.log`);
  return logFilePath;
}

function formatLine(level: LogLevel, scope: string, message: string, meta?: unknown): string {
  const ts = new Date().toISOString();
  const suffix = meta === undefined ? "" : ` ${safeJson(meta)}`;
  return `[${ts}] [${level.toUpperCase()}] [${scope}] ${message}${suffix}\n`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
  const line = formatLine(level, scope, message, meta);
  const consoleFn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  consoleFn(line.trimEnd());
  try {
    fs.appendFileSync(ensureLogFile(), line, "utf-8");
  } catch {
    // Logging must never crash the app.
  }
}

export const logger = {
  info: (scope: string, message: string, meta?: unknown) => write("info", scope, message, meta),
  warn: (scope: string, message: string, meta?: unknown) => write("warn", scope, message, meta),
  error: (scope: string, message: string, meta?: unknown) => write("error", scope, message, meta),
  getLogFilePath: () => {
    try {
      return ensureLogFile();
    } catch {
      return null;
    }
  },
};