import * as fs from "node:fs";
import * as path from "node:path";
import type { McpTool } from "../mcp/server.ts";
import { acquireGpuLock } from "../gpu/lock.ts";
import { fillTemplate, loadTemplate, loadTemplateDefaults } from "../comfy/templates.ts";
import { outputFiles } from "../comfy/client.ts";
import { parseWorkflow, type WorkflowLike } from "../comfy/validate.ts";
import { isRecord } from "../mcp/protocol.ts";
import { bool, num, str } from "../util/json.ts";
import { loadTemplateAvailability, safeOutputName, templateDirs, templateValues, type ToolDeps } from "./common.ts";

function isLocalFile(value: string): boolean {
  try {
    return Boolean(value) && !/^https?:\/\//i.test(value) && fs.existsSync(value) && fs.statSync(value).isFile();
  } catch {
    return false;
  }
}

async function uploadForToken(client: ToolDeps["client"], token: string, file: string): Promise<string> {
  if (!isLocalFile(file)) throw new Error(`上传文件不存在: ${file}`);
  return /AUDIO|WAV|VOICE|SPEECH|MUSIC/i.test(token)
    ? client.uploadAudio(file)
    : client.uploadImage(file);
}

/**
 * Turn local file paths into ComfyUI input names:
 * 1. explicit `uploads: [{token, path}]`,
 * 2. any param whose token looks like an image/audio input and whose value is
 *    an existing local file (REF_IMAGE_1, FIRST_FRAME, AUDIO, ...).
 */
async function prepareUploads(
  client: ToolDeps["client"],
  params: Record<string, unknown>,
  uploads: unknown,
): Promise<Record<string, string | number | undefined>> {
  const next: Record<string, unknown> = { ...params };
  for (const item of Array.isArray(uploads) ? uploads : []) {
    if (!isRecord(item)) continue;
    const token = str(item.token);
    const file = str(item.path);
    if (!token || !file) continue;
    next[token] = await uploadForToken(client, token, file);
  }
  for (const [token, value] of Object.entries(next)) {
    if (typeof value !== "string" || !isLocalFile(value)) continue;
    if (!/(IMAGE|AUDIO|MASK|FACE|FRAME|REF|VIDEO|WAV|VOICE)/i.test(token)) continue;
    next[token] = await uploadForToken(client, token, value);
  }
  const values: Record<string, string | number | undefined> = {};
  for (const [key, value] of Object.entries(next)) {
    if (typeof value === "string" || typeof value === "number") values[key] = value;
  }
  return values;
}

export function composeAndRunTool(deps: ToolDeps): McpTool {
  const { config, client, log } = deps;
  return {
    name: "comfy_compose_and_run",
    description:
      "编排并执行 ComfyUI 工作流：加载模板或传入工作流，注入参数/上传本地图片音频，自动获取全局 GPU 锁后提交队列，轮询到完成并下载输出，返回本地绝对路径。",
    inputSchema: {
      type: "object",
      properties: {
        template: { type: "string", description: "模板名（与 workflow 二选一），如 storyboard-first-frame" },
        workflow: { type: "object", description: "API 格式工作流对象（也接受 JSON 字符串）" },
        params: {
          type: "object",
          description: "占位符参数：如 { \"PROMPT\": \"...\", \"NEGATIVE\": \"...\", \"WIDTH\": 1280, \"HEIGHT\": 720, \"SEED\": 42, \"STEPS\": 24, \"CFG\": 6 }",
        },
        uploads: {
          type: "array",
          description: "需要上传到 ComfyUI 的本地文件（可选；params 里的本地图片/音频路径也会自动上传）",
          items: {
            type: "object",
            properties: {
              token: { type: "string", description: "占位符名，如 REF_IMAGE_1" },
              path: { type: "string", description: "本地绝对路径" },
            },
            required: ["token", "path"],
          },
        },
        outputDir: { type: "string", description: "输出目录（默认 COMFYUI_OUTPUT_DIR）" },
        outputName: { type: "string", description: "输出文件名前缀（默认 comfy）" },
        timeoutMs: { type: "number", description: "渲染超时（默认 COMFYUI_REQUEST_TIMEOUT_MS）" },
        acquireGpuLock: { type: "boolean", description: "执行前获取全局 GPU 互斥锁（默认 true）" },
        lockWaitMs: { type: "number", description: "等待 GPU 锁的最长时间（默认 GPU_LOCK_WAIT_MS）" },
      },
    },
    handler: async (args) => {
      const values = await prepareUploads(
        client,
        templateValues(args.params) as Record<string, unknown>,
        args.uploads,
      );

      let workflow: WorkflowLike;
      let templateName: string | undefined;
      if (str(args.template)) {
        const dirs = templateDirs(config);
        const loaded = loadTemplate(str(args.template), dirs);
        const availability = loadTemplateAvailability(loaded.name, dirs);
        if (availability?.status && availability.status !== "available") {
          throw new Error(
            `模板 ${loaded.name} 当前不可用：${availability.reason ?? availability.status}` +
              `${availability.requires?.length ? `（需要：${availability.requires.join(", ")}）` : ""}。` +
              "请先补齐依赖（comfy_validate_workflow）或改用可用模板 storyboard-first-frame。",
          );
        }
        workflow = fillTemplate(loaded.workflow, { ...loadTemplateDefaults(loaded.file), ...values }) as WorkflowLike;
        templateName = loaded.name;
      } else if (args.workflow !== undefined) {
        workflow = fillTemplate(parseWorkflow(args.workflow) as Record<string, unknown>, values) as WorkflowLike;
      } else {
        throw new Error("需要 template（模板名）或 workflow（API 格式对象）");
      }

      if (!(await client.health())) {
        throw new Error(`ComfyUI 不可达：${config.baseUrl}。请先启动 ComfyUI 或检查 COMFYUI_BASE_URL`);
      }

      const waitMs = num(args.lockWaitMs) ?? config.gpuLockWaitMs;
      const useLock = bool(args.acquireGpuLock, true);
      const lock = useLock
        ? await acquireGpuLock({
            rootDir: config.gpuLockDir,
            owner: config.gpuLockOwner,
            kind: "comfyui",
            waitMs,
            leaseMs: config.gpuLockLeaseMs,
            priority: 3,
          })
        : undefined;

      const started = Date.now();
      try {
        log(`提交 ComfyUI 工作流（${Object.keys(workflow).length} 节点，锁 ${lock ? "已获取" : "未使用"}）`);
        const promptId = await client.queuePrompt(workflow);
        log(`ComfyUI prompt_id=${promptId}，等待渲染…`);
        const { outputs } = await client.waitForPrompt(promptId, {
          timeoutMs: num(args.timeoutMs) ?? config.requestTimeoutMs,
          onProgress: (progress) =>
            log(`渲染中 ${Math.round(progress.elapsedMs / 1000)}s，队列 running=${progress.queue.running} pending=${progress.queue.pending}`),
        });
        const outputDir = str(args.outputDir) || config.outputDir;
        fs.mkdirSync(outputDir, { recursive: true });
        const base = path.join(outputDir, `${safeOutputName(str(args.outputName) || "comfy")}-${Date.now()}`);
        const result = await client.downloadOutputs(outputFiles(outputs), base);
        return {
          ok: true,
          promptId,
          kind: result.kind,
          primary: result.primary,
          files: result.files,
          elapsedMs: Date.now() - started,
          lock: lock ? { owner: lock.owner, kind: lock.kind, acquiredAt: lock.acquiredAt } : undefined,
          template: templateName,
        };
      } finally {
        lock?.release();
      }
    },
  };
}
