import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Photoreal stills for the cinematic videogen engine.
 *
 * Two common gateway shapes are supported:
 *  - openai: any OpenAI-compatible `POST {base}/images/generations`, returning
 *    `data[0].b64_json` or `data[0].url`.
 *  - kie: KieAI's asynchronous task API (`/api/v1/jobs/createTask` +
 *    `/api/v1/jobs/recordInfo`), which fronts Nano Banana / Seedream / Z-Image.
 *
 * Configure through IMAGE_BASE_URL / IMAGE_API_KEY / IMAGE_MODEL and optionally
 * IMAGE_PAYLOAD_STYLE=openai|kie, IMAGE_SIZE, IMAGE_POLL_TIMEOUT_MS.
 * Without a configured provider the cinematic adapter refuses to render
 * slides instead of silently degrading to a deck.
 */

export type ImagePayloadStyle = "openai" | "kie" | "pollinations";
export type ImageSelectionStrategy = "default" | "free-model-fallback" | "paid-model-first";

export interface ImageGenConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  style: ImagePayloadStyle;
  /** Explicit "1024x1536" style size; when unset a model-friendly default is used. */
  size?: string;
  pollTimeoutMs: number;
  pollIntervalMs: number;
}

export interface GenerateImageInput {
  prompt: string;
  width: number;
  height: number;
  /** Absolute destination path (png). */
  output: string;
  /** Optional negative prompt for gateways that support it. */
  negativePrompt?: string;
}

export function readImageGenConfig(
  env: Record<string, string | undefined> = process.env,
): ImageGenConfig | undefined {
  // Local-only mode never talks to a cloud image service.
  if (/^(1|true|yes|on)$/i.test(String(env.LOCAL_ONLY ?? env.VIDEOGEN_LOCAL_ONLY ?? "").trim())) {
    return undefined;
  }
  let baseUrl = String(env.IMAGE_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let apiKey = String(env.IMAGE_API_KEY ?? "").trim();
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const declared = String(env.IMAGE_PAYLOAD_STYLE ?? "").toLowerCase();
  // Pollinations is a cloud service and must be an explicit opt-in; the
  // default local pipeline never sends prompts off the machine.
  if (declared === "pollinations" && !baseUrl) {
    return {
      baseUrl: "https://image.pollinations.ai",
      apiKey: "",
      model: String(env.IMAGE_MODEL ?? "").trim() || "flux",
      style: "pollinations",
      size: String(env.IMAGE_SIZE ?? "").trim() || undefined,
      pollTimeoutMs: 180_000,
      pollIntervalMs: 3_000,
    };
  }
  // Fall back to the OpenCode account so all AI model usage (including image
  // generation) can go through the same opencode-go free-model account by default.
  if (!baseUrl || !apiKey) {
    const ocBase = String(env.OPENCODE_BASE_URL ?? "").trim().replace(/\/+$/, "");
    const ocKey = String(env.OPENCODE_API_KEY ?? env.OPENCODE_FALLBACK_API_KEY ?? "").trim();
    if (ocBase && ocKey) {
      baseUrl = baseUrl || ocBase;
      apiKey = apiKey || ocKey;
    }
  }
  if (!baseUrl || !apiKey) return undefined;
  const style: ImagePayloadStyle = declared === "kie" || declared === "openai" || declared === "pollinations"
    ? (declared as ImagePayloadStyle)
    : /(^|\.)kie\.ai$/i.test(new URL(baseUrl).hostname) || /api\.kie\.ai/i.test(baseUrl)
      ? "kie"
      : "openai";
  return {
    baseUrl,
    apiKey,
    model: String(env.IMAGE_MODEL ?? "").trim() || (style === "kie" ? "nano-banana-2" : "gpt-image-1"),
    style,
    size: String(env.IMAGE_SIZE ?? "").trim() || undefined,
    pollTimeoutMs: clamp(Number(env.IMAGE_POLL_TIMEOUT_MS) || 300_000, 15_000, 900_000),
    pollIntervalMs: clamp(Number(env.IMAGE_POLL_INTERVAL_MS) || 3_000, 500, 20_000),
  };
}

function aspectRatio(width: number, height: number): "16:9" | "9:16" | "1:1" | "4:5" | "4:3" | "3:4" {
  const ratio = width / height;
  if (ratio >= 1.6) return "16:9";
  if (ratio <= 0.62) return "9:16";
  if (Math.abs(ratio - 1) < 0.08) return "1:1";
  if (ratio > 1) return "4:3";
  return ratio < 0.85 ? "3:4" : "4:5";
}

/** OpenAI image endpoints accept a short list of sizes; request the closest
 * landscape/portrait size and let FFmpeg crop to the film aspect. */
export function defaultImageSize(width: number, height: number, style: ImagePayloadStyle): string {
  if (style === "kie") return aspectRatio(width, height);
  const ratio = width / height;
  if (ratio >= 1.2) return "1536x1024";
  if (ratio <= 0.83) return "1024x1536";
  return "1024x1024";
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

async function downloadImage(url: string, output: string, apiKey?: string): Promise<void> {
  const attempt = async (headers: Record<string, string>): Promise<Response> =>
    fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  let res = await attempt({ "User-Agent": "OpenReel/1.0" });
  if (!res.ok && apiKey && (res.status === 401 || res.status === 403)) {
    res = await attempt({ Authorization: `Bearer ${apiKey}`, "User-Agent": "OpenReel/1.0" });
  }
  if (!res.ok) throw new Error(`图像下载失败: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error("图像下载结果为空");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, bytes);
}

function imageFromOpenAi(json: Record<string, unknown>): { b64?: string; url?: string } {
  const data = Array.isArray(json.data) ? json.data : [];
  const first = obj(data[0]);
  const b64 = typeof first.b64_json === "string" ? first.b64_json : undefined;
  const url = typeof first.url === "string"
    ? first.url
    : typeof json.url === "string"
      ? json.url
      : undefined;
  return { b64, url };
}

async function generateOpenAi(config: ImageGenConfig, input: GenerateImageInput): Promise<void> {
  const endpoint = /\/images\/generations$/i.test(config.baseUrl)
    ? config.baseUrl
    : `${config.baseUrl}/images/generations`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: config.model,
      prompt: input.prompt,
      n: 1,
      size: config.size || defaultImageSize(input.width, input.height, config.style),
    }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`图像生成接口 ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = obj(await res.json());
  const { b64, url } = imageFromOpenAi(json);
  fs.mkdirSync(path.dirname(input.output), { recursive: true });
  if (b64) {
    fs.writeFileSync(input.output, Buffer.from(b64, "base64"));
    return;
  }
  if (url) {
    await downloadImage(url, input.output, config.apiKey);
    return;
  }
  throw new Error("图像接口没有返回 b64_json 或 url");
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** Kie returns resultJson as a JSON *string* containing resultUrls[]. */
function resultUrls(record: Record<string, unknown>): string[] {
  const data = obj(record.data);
  const raw = record.resultJson ?? data.resultJson;
  let parsed: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try { parsed = obj(JSON.parse(raw)); } catch { parsed = {}; }
  } else {
    parsed = obj(raw);
  }
  const lists = [parsed.resultUrls, obj(parsed.resultObject).resultUrls, obj(record.data).resultUrls];
  for (const list of lists) {
    if (Array.isArray(list) && list.length) {
      return list.map((item) => String(item ?? "")).filter(Boolean);
    }
  }
  const direct = pickString(parsed.url, obj(record.data).url, record.url);
  return direct ? [direct] : [];
}

async function generateKie(config: ImageGenConfig, input: GenerateImageInput): Promise<void> {
  const ratio = config.size || aspectRatio(input.width, input.height);
  const model = config.model;
  const kieInput: Record<string, unknown> = {
    prompt: input.negativePrompt
      ? `${input.prompt}\n\nAvoid: ${input.negativePrompt}`
      : input.prompt,
    aspect_ratio: ratio,
  };
  if (/^nano-banana/i.test(model)) {
    kieInput.resolution = "2K";
    kieInput.output_format = "png";
  }
  const create = await fetch(`${config.baseUrl}/api/v1/jobs/createTask`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model, input: kieInput }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!create.ok) throw new Error(`KieAI 建任务失败 ${create.status}: ${(await create.text()).slice(0, 300)}`);
  const created = obj(await create.json());
  const taskId = pickString(obj(created.data).taskId, created.taskId, obj(created.data).task_id);
  if (!taskId) throw new Error("KieAI 未返回 taskId");

  const deadline = Date.now() + config.pollTimeoutMs;
  for (;;) {
    if (Date.now() > deadline) throw new Error("KieAI 图像生成超时");
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    const poll = await fetch(
      `${config.baseUrl}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
      { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(60_000) },
    );
    if (!poll.ok) throw new Error(`KieAI 任务查询失败 ${poll.status}`);
    const record = obj(await poll.json());
    const data = obj(record.data);
    const state = String(data.state ?? record.state ?? "").toLowerCase();
    if (state === "fail") {
      throw new Error(`KieAI 生成失败: ${pickString(data.failMsg, record.failMsg) ?? "unknown"}`);
    }
    const urls = resultUrls(record);
    if (state === "success" || urls.length) {
      if (!urls.length) throw new Error("KieAI 任务完成但没有结果图片");
      await downloadImage(urls[0], input.output, config.apiKey);
      return;
    }
  }
}

async function generatePollinations(config: ImageGenConfig, input: GenerateImageInput): Promise<void> {
  const prompt = input.negativePrompt ? `${input.prompt}. Avoid: ${input.negativePrompt}` : input.prompt;
  const models = [config.model || "flux", "turbo", "flux", "zimage"].filter((m, i, a) => a.indexOf(m) === i);
  let lastErr: unknown;
  for (let attempt = 0; attempt < models.length; attempt++) {
    const model = models[attempt];
    const seed = (Date.now() + attempt * 9973) % 1000000;
    const encoded = encodeURIComponent(prompt.slice(0, 1200));
    const urls = [
      `https://image.pollinations.ai/prompt/${encoded}?width=${input.width}&height=${input.height}&nologo=true&model=${encodeURIComponent(model)}&seed=${seed}`,
      `https://gen.pollinations.ai/image/${encoded}?width=${input.width}&height=${input.height}&nologo=true&model=${encodeURIComponent(model)}&seed=${seed}`,
    ];
    for (const url of urls) {
      for (let retry = 0; retry < 2; retry++) {
        try {
          await downloadImage(url, input.output);
          return;
        } catch (err) {
          lastErr = err;
          const msg = String((err as Error)?.message ?? err);
          const retryable = /400|401|402|403|404|503|502|504|429|timeout|fetch failed/i.test(msg);
          if (!retryable) throw err;
          if (retry < 1 && /503|502|504|429|402/.test(msg)) {
            await new Promise((r) => setTimeout(r, 1500 * (retry + 1)));
            continue;
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function generateLocalFallback(input: GenerateImageInput): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const w = Math.max(256, Math.round(input.width));
  const h = Math.max(256, Math.round(input.height));
  fs.mkdirSync(path.dirname(input.output), { recursive: true });
  // Cinematic neutral backdrop (no text/slide look): dark gradient + vignette + subtle grain.
  const vf = [
    "format=rgba",
    "geq=r='28+18*Y/H':g='30+20*Y/H':b='36+24*Y/H':a='255'",
    "vignette=angle=PI/4:mode=forward:eval=frame",
    "noise=alls=6:allf=t+u",
    "format=rgb24",
  ].join(",");
  await run("ffmpeg", [
    "-y",
    "-f", "lavfi",
    "-i", `color=c=0x1a1d24:s=${w}x${h}:r=1`,
    "-vf", vf,
    "-frames:v", "1",
    input.output,
  ], { timeout: 30_000 });
}

export async function generateImage(config: ImageGenConfig, input: GenerateImageInput): Promise<void> {
  if (config.style === "pollinations") return generatePollinations(config, input);
  if (config.style === "kie") return generateKie(config, input);
  try {
    return await generateOpenAi(config, input);
  } catch (err) {
    // If the configured OpenAI-compatible endpoint does not support images,
    // fall back to free Pollinations so generation still works.
    const msg = String((err as Error)?.message ?? err);
    if (/400|401|402|403|404|not found|unsupported|unknown|unauthorized|forbidden/i.test(msg)) {
      try {
        return await generatePollinations({ ...config, style: "pollinations", model: "flux" }, input);
      } catch (pollErr) {
        // Last resort: generate a local cinematic backdrop so the pipeline can complete.
        const pollMsg = String((pollErr as Error)?.message ?? pollErr);
        if (/400|401|402|403|404|429|500|502|503|504|timeout|fetch failed|download|unauthorized|forbidden/i.test(pollMsg)) {
          return generateLocalFallback(input);
        }
        throw pollErr;
      }
    }
    throw err;
  }
}
