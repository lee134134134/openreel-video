import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

let logFile: string | null = null;

function resolveLogDir(): string {
  const dataDir = process.env.OPENREEL_DATA_DIR || path.join(os.homedir(), ".openreel", "server");
  return path.join(dataDir, "logs");
}

export function initServerFileLogger(): string {
  if (logFile) return logFile;
  const dir = resolveLogDir();
  fs.mkdirSync(dir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  logFile = path.join(dir, `server-${date}.log`);
  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  const write = (level: string, args: unknown[]) => {
    const line = `[${new Date().toISOString()}] [${level}] ${args.map((a) => (typeof a === "string" ? a : safe(a))).join(" ")}\n`;
    try { fs.appendFileSync(logFile!, line, "utf-8"); } catch { /* ignore */ }
  };
  const safe = (v: unknown) => { try { return JSON.stringify(v); } catch { return String(v); } };
  console.log = (...args: unknown[]) => { original.log(...args); write("INFO", args); };
  console.warn = (...args: unknown[]) => { original.warn(...args); write("WARN", args); };
  console.error = (...args: unknown[]) => { original.error(...args); write("ERROR", args); };
  return logFile;
}

export function getServerLogFile(): string | null {
  return logFile;
}
