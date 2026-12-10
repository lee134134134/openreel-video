import { useCallback, useState } from "react";
import { AI_PROVIDER_DEFAULTS, useAIConnectionStore, type AIProvider } from "../../../stores/ai-connection-store";
import { autoConnectServerModel } from "../../../services/agent/server-llm-transport";

const inputClass = "mt-1.5 w-full rounded-md border border-border bg-bg-2 px-3 py-2 text-sm text-fg focus:outline-hidden focus:ring-1 focus:ring-accent disabled:opacity-50";
export function AIConnectionPanel({ disabled = false }: { disabled?: boolean }) {
  const connection = useAIConnectionStore();
  const [searching, setSearching] = useState(false);
  const [note, setNote] = useState<{ message: string; error: boolean } | null>(null);

  const searchFreeModel = useCallback(async (): Promise<void> => {
    setSearching(true);
    setNote(null);
    try {
      const model = await autoConnectServerModel();
      setNote({ message: `已自动连接 OpenCode Go 免费模型：${model}`, error: false });
    } catch (error) {
      setNote({
        message: error instanceof Error ? error.message : "无法自动搜索 OpenCode Go 免费模型。",
        error: true,
      });
    } finally {
      setSearching(false);
    }
  }, []);

  return (
    <div className="space-y-4 text-xs">
      <div className="rounded-lg border border-border bg-bg-1 p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-fg">OpenCode Go 免费模型</div>
            <p className="mt-1 text-[11px] leading-relaxed text-fg-muted">
              {connection.mode === "server"
                ? connection.model
                  ? `已自动选择免费模型：${connection.model}`
                  : "进入对话或点击右侧按钮时，自动搜索账户下的免费模型。"
                : "当前使用下方自定义接口；点击可切回服务器自动选择的免费模型。"}
            </p>
          </div>
          <button
            type="button"
            disabled={disabled || searching}
            className="shrink-0 rounded-md border border-border bg-bg-2 px-2.5 py-1.5 text-[11px] font-medium text-fg transition-colors hover:border-accent/60 hover:text-accent disabled:opacity-50"
            onClick={() => { void searchFreeModel(); }}
          >
            {searching ? "正在搜索…" : "自动搜索免费模型"}
          </button>
        </div>
        {note && (
          <p className={`mt-2 text-[11px] leading-relaxed ${note.error ? "text-status-error" : "text-status-success"}`}>
            {note.message}
          </p>
        )}
      </div>

      <div className="border-t border-border pt-3 text-[11px] font-medium text-fg-2">自定义接口（自带密钥）</div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-fg-2">提供商
          <select aria-label="AI provider" className={inputClass} disabled={disabled} value={connection.provider} onChange={(e) => { const provider = e.target.value as AIProvider; connection.configure({ provider, ...AI_PROVIDER_DEFAULTS[provider], apiKey: "" }); }}>
            <option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="compatible">OpenAI 兼容 / 本地</option>
          </select>
        </label>
        <label className="block text-fg-2">模型 ID<input aria-label="AI model ID" className={inputClass} disabled={disabled} value={connection.model} onChange={(e) => connection.configure({ model: e.target.value })} spellCheck={false} /></label>
      </div>
        <label className="block text-fg-2">接口地址（Base URL）<input aria-label="AI base URL" className={inputClass} disabled={disabled} value={connection.baseUrl} onChange={(e) => connection.configure({ baseUrl: e.target.value })} spellCheck={false} /></label>
        <label className="block text-fg-2">会话 API 密钥<input aria-label="Session API key" type="password" autoComplete="off" className={inputClass} disabled={disabled} value={connection.apiKey} onChange={(e) => connection.configure({ apiKey: e.target.value })} /></label>
        {connection.apiKey && <button type="button" disabled={disabled} className="text-accent underline" onClick={connection.forgetKey}>清除密钥</button>}
        <p className="text-[11px] leading-relaxed text-fg-muted">密钥仅保存在当前标签页，刷新后清除。编辑请求和预览帧会直接发送给你的服务商。本地接口可以不填密钥。</p>
    </div>
  );
}
