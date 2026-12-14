import { spawn } from "node:child_process";

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Called for every complete stdout/stderr line (already trimmed). */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  maxOutputChars?: number;
}

export interface RunProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Spawn without a shell (arguments stay arguments), capture capped output and
 * kill the child on timeout. Rejects only when the binary cannot be started.
 */
export function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<RunProcessResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const maxOutput = options.maxOutputChars ?? 400_000;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pending = { stdout: "", stderr: "" };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    const collect = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      const text = chunk.toString();
      if (stream === "stdout") {
        if (stdout.length < maxOutput) stdout += text.slice(0, maxOutput - stdout.length);
      } else if (stderr.length < maxOutput) {
        stderr += text.slice(0, maxOutput - stderr.length);
      }
      if (!options.onLine) return;
      pending[stream] += text;
      let index = pending[stream].indexOf("\n");
      while (index >= 0) {
        const line = pending[stream].slice(0, index).trim();
        pending[stream] = pending[stream].slice(index + 1);
        if (line) options.onLine(line, stream);
        index = pending[stream].indexOf("\n");
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`无法启动 ${command}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = pending[stream].trim();
        if (rest && options.onLine) options.onLine(rest, stream);
      }
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}
