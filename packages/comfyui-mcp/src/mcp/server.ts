import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  errorResponse,
  isJsonRpcRequest,
  isRecord,
  resultResponse,
  type JsonRpcId,
  type JsonRpcResponse,
} from "./protocol.ts";

export interface McpServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  /** Flat JSON Schema for the arguments (small free models parse it best). */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export const LATEST_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

function negotiateProtocol(requested: unknown): string {
  const value = typeof requested === "string" ? requested : "";
  return SUPPORTED_PROTOCOL_VERSIONS.includes(value) ? value : LATEST_PROTOCOL_VERSION;
}

function textResult(value: unknown): McpToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text: text ?? "null" }] };
}

/** Transport-agnostic MCP JSON-RPC handling: initialize, ping, tools/list, tools/call. */
export class McpServerCore {
  private readonly info: McpServerInfo;
  private readonly tools = new Map<string, McpTool>();

  constructor(info: McpServerInfo) {
    this.info = info;
  }

  registerTool(tool: McpTool): void {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`非法工具名: ${tool.name}`);
    if (this.tools.has(tool.name)) throw new Error(`工具重复注册: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  listTools(): Array<Pick<McpTool, "name" | "description" | "inputSchema">> {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  async callTool(name: string, args: unknown): Promise<McpToolResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`未知工具: ${name}`);
    if (args !== undefined && !isRecord(args)) throw new Error("工具参数必须是对象");
    try {
      return textResult(await tool.handler(isRecord(args) ? args : {}));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: `错误: ${message}` }], isError: true };
    }
  }

  /** Returns undefined for notifications (no id), as JSON-RPC requires. */
  async handleMessage(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isJsonRpcRequest(message)) {
      const id = isRecord(message) && (typeof message.id === "string" || typeof message.id === "number" || message.id === null)
        ? (message.id as JsonRpcId)
        : null;
      return errorResponse(id, INVALID_PARAMS, "Invalid JSON-RPC 2.0 request");
    }
    const id = message.id;
    const isNotification = id === undefined;
    const reply = (response: JsonRpcResponse): JsonRpcResponse | undefined => (isNotification ? undefined : response);
    const params = isRecord(message.params) ? message.params : {};

    try {
      switch (message.method) {
        case "initialize":
          return reply(resultResponse(id ?? null, {
            protocolVersion: negotiateProtocol(params.protocolVersion),
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: this.info.name, version: this.info.version },
            ...(this.info.instructions ? { instructions: this.info.instructions } : {}),
          }));
        case "notifications/initialized":
        case "notifications/cancelled":
        case "notifications/roots/list_changed":
          return undefined;
        case "ping":
          return reply(resultResponse(id ?? null, {}));
        case "tools/list":
          return reply(resultResponse(id ?? null, { tools: this.listTools() }));
        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          if (!name || !this.tools.has(name)) {
            return reply(errorResponse(id ?? null, INVALID_PARAMS, `未知工具: ${name || "(空)"}`));
          }
          const result = await this.callTool(name, params.arguments);
          return reply(resultResponse(id ?? null, result));
        }
        default:
          return reply(errorResponse(id ?? null, METHOD_NOT_FOUND, `Method not found: ${message.method}`));
      }
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      return reply(errorResponse(id ?? null, INTERNAL_ERROR, messageText));
    }
  }
}
