/**
 * Extract the JSON plan an LLM returned. Gateways often wrap it in a fenced
 * block or add prose around it; both shapes are accepted. Kept dependency-free
 * so every service (planner, prompt director, script adapter) can share it
 * without creating an import cycle.
 */
export function extractPlanJson(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = fenced ?? content.match(/\{[\s\S]*\}/)?.[0];
  if (!candidate) throw new Error("LLM 响应中没有 JSON 计划");
  return JSON.parse(candidate) as unknown;
}
