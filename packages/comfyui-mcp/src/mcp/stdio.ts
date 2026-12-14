import * as readline from "node:readline";
import { errorResponse, PARSE_ERROR, type JsonRpcResponse } from "./protocol.ts";
import type { McpServerCore } from "./server.ts";

function writeResponse(response: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

/**
 * Newline-delimited JSON-RPC over stdio. stdout carries protocol frames only:
 * console.log is redirected to stderr, every log must use console.error.
 */
export function startStdioServer(server: McpServerCore): void {
  console.log = (...args: unknown[]) => console.error(...args);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain: Promise<void> = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let message: unknown;
      try {
        message = JSON.parse(trimmed);
      } catch {
        writeResponse(errorResponse(null, PARSE_ERROR, "Parse error"));
        return;
      }
      const response = await server.handleMessage(message);
      if (response) writeResponse(response);
    }).catch((error: unknown) => {
      console.error("[comfyui-mcp] 处理请求失败:", error);
    });
  });

  rl.on("close", () => {
    void chain.finally(() => process.exit(0));
  });
}
