import { makeClientFromSend, type LLMClient } from "@openreel/agent";
import { apiRequest, getServerConnection } from "../server-ai/api";
import { useAIConnectionStore } from "../../stores/ai-connection-store";

/**
 * AI 编辑器 auto-connect: ask the local server which free OpenCode model it
 * resolved (from either account), then use that model through the server
 * proxy. No key, base URL or manual model search is required in the browser.
 */
export async function autoConnectServerModel(): Promise<string> {
  const connection = await getServerConnection();
  if (!connection.keyConfigured) {
    throw new Error("服务器未配置 OpenCode 账号密钥（Go 或 personal），无法自动连接免费模型。");
  }
  const model = connection.model || connection.freeModel || connection.freeModels[0];
  if (!model) {
    throw new Error("两个 OpenCode 账号下都没有可用的免费模型。");
  }
  useAIConnectionStore.getState().configure({
    mode: "server",
    provider: "compatible",
    baseUrl: connection.baseUrl,
    model,
    apiKey: "",
  });
  return model;
}

/** Chat client whose requests go through the server proxy, keeping the
 *  OpenCode keys server-side and forcing a free model. */
export function makeServerLLMClient(model: string): LLMClient {
  return makeClientFromSend({
    provider: "openai",
    model,
    send: async (body: unknown) =>
      apiRequest<unknown>("/llm/chat", {
        method: "POST",
        body: JSON.stringify(body),
      }),
  });
}
