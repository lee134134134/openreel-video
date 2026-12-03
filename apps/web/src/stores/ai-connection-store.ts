import { create } from "zustand";

export type AIProvider = "openai" | "anthropic" | "compatible";
export const AI_PROVIDER_DEFAULTS: Record<AIProvider, { baseUrl: string; model: string }> = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  anthropic: { baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5" },
  compatible: { baseUrl: "http://localhost:1234/v1", model: "local-model" },
};

/** `server` uses the OpenCode Go free model discovered by the local server.
 *  `byok` keeps the original browser-direct custom endpoint. */
export type AIConnectionMode = "server" | "byok";

interface AIConnectionState {
  mode: AIConnectionMode;
  provider: AIProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  configure: (options: Partial<Pick<AIConnectionState, "mode" | "provider" | "baseUrl" | "model" | "apiKey">>) => void;
  forgetKey: () => void;
}

/** Intentionally no persistence: keys and connection details stay in this tab. */
export const useAIConnectionStore = create<AIConnectionState>((set) => ({
  // Start in server mode with no model: the free OpenCode Go model is
  // discovered on first use, so a placeholder like `gpt-4o` never looks
  // connected.
  mode: "server",
  provider: "openai",
  baseUrl: "",
  model: "",
  apiKey: "",
  configure: (options) =>
    set((state) => ({
      ...options,
      // Typing in the custom fields is an explicit opt-out of the server model.
      mode: options.mode ?? (options.provider || options.baseUrl || options.model || options.apiKey ? "byok" : state.mode),
    })),
  forgetKey: () => set({ apiKey: "" }),
}));
