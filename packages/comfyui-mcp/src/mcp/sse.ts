import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { errorResponse, PARSE_ERROR } from "./protocol.ts";
import type { McpServerCore } from "./server.ts";
import type { Logger } from "../util/log.ts";

export interface SseServerOptions {
  port?: number;
  host?: string;
  log?: Logger;
}

interface SseSession {
  id: string;
  res: http.ServerResponse;
  keepAlive: NodeJS.Timeout;
}

const MAX_BODY = 4 * 1024 * 1024;

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw new Error("请求体过大");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sseWrite(res: http.ServerResponse, event: string, data: string): void {
  res.write(`event: ${event}\ndata: ${data}\n\n`);
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Two HTTP transports in one listener:
 * - legacy MCP SSE: GET /sse + POST /message?sessionId=...
 * - streamable HTTP: POST /mcp (single JSON response)
 */
export function startSseServer(server: McpServerCore, options: SseServerOptions = {}): http.Server {
  const sessions = new Map<string, SseSession>();
  const log = options.log ?? (() => undefined);

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        json(res, 200, { ok: true, name: "comfyui-mcp", transport: "sse" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/sse") {
        const id = randomUUID();
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.flushHeaders?.();
        const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
        keepAlive.unref?.();
        const session: SseSession = { id, res, keepAlive };
        sessions.set(id, session);
        sseWrite(res, "endpoint", `/message?sessionId=${id}`);
        req.on("close", () => {
          clearInterval(keepAlive);
          sessions.delete(id);
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/message") {
        const session = sessions.get(url.searchParams.get("sessionId") ?? "");
        if (!session) {
          json(res, 404, { error: "未知 session，请先连接 /sse" });
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(await readBody(req));
        } catch {
          sseWrite(session.res, "message", JSON.stringify(errorResponse(null, PARSE_ERROR, "Parse error")));
          json(res, 202, { accepted: true });
          return;
        }
        const response = await server.handleMessage(message);
        if (response) sseWrite(session.res, "message", JSON.stringify(response));
        json(res, 202, { accepted: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/mcp") {
        let message: unknown;
        try {
          message = JSON.parse(await readBody(req));
        } catch {
          json(res, 400, errorResponse(null, PARSE_ERROR, "Parse error"));
          return;
        }
        const response = await server.handleMessage(message);
        if (!response) {
          res.writeHead(202);
          res.end();
          return;
        }
        json(res, 200, response);
        return;
      }

      json(res, 404, { error: "not found" });
    })().catch((error: unknown) => {
      log("SSE 请求失败:", error);
      if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    });
  });

  const port = options.port ?? (Number(process.env.COMFYUI_MCP_PORT) || 3920);
  const host = options.host ?? process.env.COMFYUI_MCP_HOST ?? "127.0.0.1";
  httpServer.listen(port, host, () => log(`comfyui-mcp SSE/HTTP 监听 http://${host}:${port}（/sse, /message, /mcp）`));
  return httpServer;
}
