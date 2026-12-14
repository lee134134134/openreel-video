/**
 * stdout is the MCP wire in stdio mode, so every log line goes to stderr.
 */
export type Logger = (...args: unknown[]) => void;

export function createLogger(scope = "comfyui-mcp"): Logger {
  return (...args: unknown[]) => {
    const time = new Date().toISOString().slice(11, 19);
    console.error(`[${time}] [${scope}]`, ...args);
  };
}

export const log: Logger = createLogger();
