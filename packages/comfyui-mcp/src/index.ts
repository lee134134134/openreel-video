#!/usr/bin/env node
import { loadConfig, loadDotEnv } from "./config.ts";
import { createComfyRuntime, SERVER_VERSION } from "./runtime.ts";
import { startStdioServer } from "./mcp/stdio.ts";
import { startSseServer } from "./mcp/sse.ts";
import { createLogger } from "./util/log.ts";

function argValue(argv: string[], name: string): string | undefined {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function main(): void {
  loadDotEnv();
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log([
      "comfyui-mcp - ComfyUI autonomous orchestration MCP server",
      "",
      "用法: node src/index.ts [选项]",
      "  --sse            用 SSE/HTTP 传输（默认 stdio）",
      "  --port <n>       SSE/HTTP 端口（默认 3920，或 COMFYUI_MCP_PORT）",
      "  --list-tools     打印工具清单后退出",
      "  --version        打印版本后退出",
      "",
      "环境变量见 packages/comfyui-mcp/README.md 与 .env.example。",
    ].join("\n"));
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(SERVER_VERSION);
    return;
  }

  const runtime = createComfyRuntime(loadConfig());
  if (argv.includes("--list-tools")) {
    console.log(JSON.stringify(runtime.server.listTools(), null, 2));
    return;
  }
  if (argv.includes("--sse") || argv.includes("--http")) {
    const log = createLogger("comfyui-mcp");
    const port = Number(argValue(argv, "--port") ?? process.env.COMFYUI_MCP_PORT ?? 3920);
    const server = startSseServer(runtime.server, { port: Number.isFinite(port) ? port : 3920, log });
    const shutdown = (): void => {
      server.close(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  startStdioServer(runtime.server);
}

main();
