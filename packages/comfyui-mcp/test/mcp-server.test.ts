import test from "node:test";
import assert from "node:assert/strict";
import { McpServerCore } from "../src/mcp/server.ts";

function buildServer(): McpServerCore {
  const server = new McpServerCore({ name: "test-server", version: "1.2.3", instructions: "hello" });
  server.registerTool({
    name: "echo",
    description: "echo the input",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    handler: (args) => ({ echoed: args.value ?? null }),
  });
  server.registerTool({
    name: "explode",
    description: "always fails",
    inputSchema: { type: "object", properties: {} },
    handler: () => {
      throw new Error("boom");
    },
  });
  return server;
}

test("initialize negotiates the protocol version and advertises tools", async () => {
  const response = await buildServer().handleMessage({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  assert.equal(response?.id, 1);
  const result = response?.result as Record<string, unknown>;
  assert.equal(result.protocolVersion, "2024-11-05");
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(result.serverInfo, { name: "test-server", version: "1.2.3" });
  assert.equal(result.instructions, "hello");
});

test("notifications get no response", async () => {
  const response = await buildServer().handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(response, undefined);
});

test("tools/list and tools/call round-trip", async () => {
  const server = buildServer();
  const list = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["echo", "explode"]);

  const call = await server.handleMessage({
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { value: "hi" } },
  });
  const result = call?.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0]!.text), { echoed: "hi" });
});

test("a failing tool becomes isError content, an unknown tool a JSON-RPC error", async () => {
  const server = buildServer();
  const failed = await server.handleMessage({
    jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "explode", arguments: {} },
  });
  const failedResult = failed?.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(failedResult.isError, true);
  assert.match(failedResult.content[0]!.text, /boom/);

  const unknown = await server.handleMessage({
    jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} },
  });
  assert.equal(unknown?.error?.code, -32602);
});

test("unknown methods and invalid requests return JSON-RPC errors", async () => {
  const server = buildServer();
  const unknown = await server.handleMessage({ jsonrpc: "2.0", id: 6, method: "resources/list" });
  assert.equal(unknown?.error?.code, -32601);
  const invalid = await server.handleMessage({ id: 7, method: 42 });
  assert.equal(invalid?.error?.code, -32602);
  assert.equal(invalid?.id, 7);
});

test("ping answers an empty result", async () => {
  const response = await buildServer().handleMessage({ jsonrpc: "2.0", id: 8, method: "ping" });
  assert.deepEqual(response?.result, {});
});
