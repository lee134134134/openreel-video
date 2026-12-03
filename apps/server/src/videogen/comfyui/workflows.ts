import * as fs from "node:fs";

/**
 * ComfyUI workflows are plain JSON in API format (node id → class_type +
 * inputs). Templates use `__TOKEN__` placeholders so one graph can serve every
 * shot. Missing tokens are left untouched on purpose: a typo surfaces as a
 * ComfyUI validation error instead of silently rendering the wrong prompt.
 */

export type WorkflowTemplate = Record<string, unknown>;
export type WorkflowValues = Record<string, string | number | undefined>;

export function loadWorkflow(filePath: string): WorkflowTemplate {
  if (!fs.existsSync(filePath)) throw new Error(`ComfyUI 工作流不存在: ${filePath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (error) {
    throw new Error(`ComfyUI 工作流不是合法 JSON（${filePath}）: ${String((error as Error)?.message ?? error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`ComfyUI 工作流必须是 API 格式对象: ${filePath}`);
  }
  return parsed as WorkflowTemplate;
}

function tokenName(value: string): string | undefined {
  const match = value.match(/^__(.+)__$/);
  return match?.[1];
}

function fillValue(value: unknown, values: WorkflowValues): unknown {
  if (typeof value === "string") {
    const exact = tokenName(value);
    if (exact !== undefined && values[exact] !== undefined) {
      const replacement = values[exact]!;
      return typeof replacement === "number" ? replacement : replacement;
    }
    let next = value;
    for (const [key, replacement] of Object.entries(values)) {
      if (replacement === undefined) continue;
      next = next.split(`__${key}__`).join(String(replacement));
    }
    return next;
  }
  if (Array.isArray(value)) return value.map((item) => fillValue(item, values));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = fillValue(item, values);
    }
    return output;
  }
  return value;
}

export function fillWorkflow(template: WorkflowTemplate, values: WorkflowValues): WorkflowTemplate {
  return fillValue(template, values) as WorkflowTemplate;
}
