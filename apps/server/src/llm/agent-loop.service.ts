import { Injectable, Logger } from "@nestjs/common";
import type {
  AgentEvent,
  LlmChatMessage,
  LlmChatResult,
  LlmStreamChunk,
  LlmToolCallRequest,
  SkillInput,
  SkillWorkflowId,
} from "@openreel/plugin-sdk";
import { OpencodeClient } from "./opencode.client";
import { ToolRegistry } from "./tool-registry.service";
import { detectWorkflowId, resolveWorkflowContractText, resolveSkillPromptText, resolveWorkflowSkills } from "./workflow-skills";

/** Tools whose own LLM pass must follow the same active skills as the chat. */
const SKILL_AWARE_TOOLS = new Set([
  "propose_videogen_plan",
  "adapt_article_to_video",
  "revise_videogen_plan",
  "analyze_reference",
  "remix_reference_plan",
]);

export const AGENT_SYSTEM_PROMPT = `You are the OpenReel Creative Agent (AI 视频/剪辑助手) for an in-browser video editor.

Operating principles:
- Use registered tools to act; never invent job ids, URLs, paths or results. Answer in the user's language (default Simplified Chinese) and explain tool errors with the next setup step.
- Route by intent and follow the active skills injected below: editing (timeline/project), subtitle, render (render/transcode/assemble/look/eval/upscale/clips), publish, plus the AI FDE Hub content workflows (article → spoken script → video script/storyboard, TTS, oral presenter/PPT, remix, repurpose, ComfyUI ops). Load and record skills in the task contract and delivery evidence as required.
- Before any generation, rendering, editing, publishing, install or batch operation, state the task contract: ① 意图 (workflow category), ② 边界 (scope, inputs/outputs, duration/resolution/voice, local vs cloud, whether install/download/publish is allowed), ③ 验收标准 (3–6 verifiable conditions). Plain Q&A may skip it.
- Never claim a task is done before it passes the stated acceptance criteria; report evidence such as job ids, file paths, ffprobe output, look/eval reports or health checks. If a required skill or capability is missing, report it — never pretend it loaded or ran.
- Defaults: 16:9, 24fps, 720p (review at 480p then upscale to 720p for release); pass 9:16 only when the user explicitly asks. Keep recurring character appearance/costume text and anchor portraits verbatim across shots, and chain the previous shot's last frame into the next shot's first frame.
- Safety: use \`opencode\` free models and the local stack; when LOCAL_ONLY=1 never fall back to cloud images/video/BGM/TTS. Confirm destructive edits, overwrites, batch reruns, installs/downloads (whitelist bootstrap only) and third-party publishing before acting; never expose credentials, API keys or cookies.
- Follow each loaded skill's steps, parameters, validation commands and prohibitions exactly; the skill docs are authoritative over general habits.`;

function summariseResult(payload: unknown): string {
  if (payload === null || payload === undefined) return "ok";
  if (typeof payload === "string") return payload.slice(0, 200);
  try {
    const json = JSON.stringify(payload);
    return json.length > 300 ? `${json.slice(0, 300)}…` : json;
  } catch {
    return "ok";
  }
}

const MAX_TOOL_RESULT_JSON = 8 * 1024;

function toolResultJson(payload: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(payload ?? { ok: true }) ?? "null";
  } catch {
    json = JSON.stringify({ error: "Tool result could not be serialized" });
  }
  return json.length > MAX_TOOL_RESULT_JSON
    ? `${json.slice(0, MAX_TOOL_RESULT_JSON)}\n...[truncated]`
    : json;
}

function modelOf(client: OpencodeClient): string {
  return (client as unknown as { config: { model: string } }).config.model;
}

/**
 * Agentic chat loop over an OpenAI-compatible streaming gateway.
 * Assistant content is forwarded as `message` events while streaming; tool
 * calls are executed serially between turns (max `maxTurns`).
 */
@Injectable()
export class AgentLoopService {
  private readonly logger = new Logger(AgentLoopService.name);

  constructor(
    private readonly llm: OpencodeClient,
    private readonly tools: ToolRegistry,
  ) {}

  async *run(
    history: LlmChatMessage[],
    opts: {
      sessionId: string;
      model?: string;
      maxTurns?: number;
      skills?: SkillInput[];
      projectId?: string;
      workflow?: SkillWorkflowId;
    },
  ): AsyncGenerator<AgentEvent, void, undefined> {
    const maxTurns = opts.maxTurns ?? 8;
    const model = opts.model || modelOf(this.llm);
    const latestUser = [...history].reverse().find((message) => message.role === "user");
    const lastUserMessage = Array.isArray(latestUser?.content)
      ? latestUser.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
      : (latestUser?.content ?? "");
    const workflow = opts.workflow ?? detectWorkflowId(lastUserMessage);
    const resolved = resolveWorkflowSkills({
      workflow,
      skills: opts.skills,
      text: lastUserMessage,
    });
    const activeSkills = resolved.skills;
    const missingSkills = resolved.missingSkillIds.length
      ? `\n缺失技能（缺少定义/提示词，不得假装已加载）：${resolved.missingSkillIds.join("、")}。`
      : "";
    const systemPrompt =
      AGENT_SYSTEM_PROMPT +
      `\n\n当前工作流：${workflow}；已加载技能（按顺序）：${activeSkills.map((skill) => skill.id).join(" → ")}。${missingSkills}` +
      "\n\n" +
      resolveSkillPromptText(activeSkills) +
      "\n\n" +
      resolveWorkflowContractText(workflow) +
      "\n\n调用 propose_videogen_plan / adapt_article_to_video / revise_videogen_plan / analyze_reference / remix_reference_plan 时，把当前激活的技能列表作为 skills 参数传入，确保分镜生成也加载相同技能。" +
      "视频生成默认旁白配置（用户上传 MD 文档或提供文章要求生成剧本与台词时）：调用 adapt_article_to_video 并传入 narrationChars=3500、speechRatio=0.88、narrationProfile=\"通用解说/图文 · 自然节奏 · 说话占 88%\"，除非用户明确指定其他字数、风格或时长；其他分镜/技能/连续性逻辑保持不变。";
    const messages: LlmChatMessage[] = [{ role: "system", content: systemPrompt }, ...history.slice(-20)];
    const toolDefs = this.tools.definitions();

    for (let turn = 0; turn < maxTurns; turn++) {
      let content = "";
      let messageEmitted = false;
      const finalCalls: LlmToolCallRequest[] = [];

      for await (const chunk of this.demandStream(messages, model, toolDefs)) {
        if (chunk.type === "content") {
          content += chunk.delta;
          if (chunk.delta) {
            messageEmitted = true;
            yield { type: "message", role: "assistant", content: chunk.delta };
          }
        } else if (chunk.type === "tool_call_delta" && chunk.final) {
          const name = (chunk.name ?? "").trim();
          if (name) {
            finalCalls.push({
              id: chunk.id ?? crypto.randomUUID(),
              type: "function",
              function: { name, arguments: chunk.argumentsDelta },
            });
          }
        } else if (chunk.type === "error") {
          yield { type: "error", message: chunk.message };
          return;
        }
      }

      if (content.length === 0 && finalCalls.length === 0) {
        // Provider delivered nothing over stream; use one non-stream fallback.
        const completion: LlmChatResult = await this.llm.complete({ model, messages, tools: toolDefs });
        content = completion.content;
        for (const tc of completion.toolCalls ?? []) {
          if (tc.function.name) finalCalls.push(tc);
        }
        if (content && !messageEmitted) {
          messageEmitted = true;
          yield { type: "message", role: "assistant", content };
        }
      }

      messages.push({
        role: "assistant",
        content,
        ...(finalCalls.length ? { toolCalls: finalCalls } : {}),
      });
      if (finalCalls.length === 0) return;

      for (const call of finalCalls) {
        yield { type: "tool_call", callId: call.id, name: call.function.name, arguments: call.function.arguments };
        let args: Record<string, unknown> = {};
        try {
          args = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        } catch {
          /* handled below as tool error */
        }
        let payload: unknown;
        let ok = true;
        try {
          const tool = this.tools.list().find((t) => t.name === call.function.name);
          if (!tool) throw new Error(`unknown tool: ${call.function.name}`);
          // The model may echo only ids (or forget skills entirely); the server
          // knows the full active list, including custom prompts, so inject it.
          if (SKILL_AWARE_TOOLS.has(call.function.name)) {
            args = { ...args, skills: activeSkills };
          }
          payload = await tool.execute(args, { sessionId: opts.sessionId, projectId: opts.projectId });
        } catch (err) {
          ok = false;
          payload = { error: String((err as Error)?.message ?? err) };
          this.logger.warn(`tool ${call.function.name} failed: ${String((err as Error)?.message ?? err)}`);
        }
        yield {
          type: "tool_result",
          callId: call.id,
          name: call.function.name,
          ok,
          summary: summariseResult(payload),
          result: payload,
        };
        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.function.name,
          content: toolResultJson(payload),
        });
      }
    }
    yield { type: "error", message: "agent loop reached max turns" };
  }

  private async *demandStream(
    messages: LlmChatMessage[],
    model: string,
    tools: ReturnType<ToolRegistry["definitions"]>,
  ): AsyncGenerator<LlmStreamChunk, void, undefined> {
    yield* this.llm.stream({ model, messages, tools });
  }
}
