import * as path from "node:path";
import type { ComfyObjectInfo, ComfyObjectInfoNode } from "./client.ts";
import {
  MODEL_EXTS,
  findInstalledModel,
  inferModelCategory,
  installedAlternatives,
  modelCategoryForInput,
  type ModelIndex,
} from "./models.ts";
import { findNodePack, type NodePack } from "./node-registry.ts";

export interface WorkflowNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
  [key: string]: unknown;
}

export type WorkflowLike = Record<string, WorkflowNode>;

export interface MissingNode {
  classType: string;
  nodeIds: string[];
  nodePack?: { name: string; repo: string };
}

export interface MissingModel {
  value: string;
  category: string;
  suggestedDir: string;
  inputName: string;
  classType: string;
  nodeId: string;
  installedAlternatives: string[];
}

export interface ValidationReport {
  ok: boolean;
  nodeCount: number;
  missingNodes: MissingNode[];
  missingModels: MissingModel[];
  warnings: string[];
}

export interface ModelRef {
  value: string;
  inputName: string;
  nodeId: string;
  classType: string;
  category: string;
}

export function parseWorkflow(raw: unknown): WorkflowLike {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(`工作流不是合法 JSON: ${String((error as Error)?.message ?? error)}`);
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("工作流必须是 API 格式对象：{ \"节点ID\": { \"class_type\": ..., \"inputs\": {...} } }");
  }
  return value as WorkflowLike;
}

export function workflowNodeClasses(workflow: WorkflowLike): string[] {
  const classes = Object.values(workflow)
    .map((node) => (node && typeof node === "object" ? String(node.class_type ?? "").trim() : ""))
    .filter(Boolean);
  return [...new Set(classes)].sort();
}

function inputSpec(node: ComfyObjectInfoNode | undefined, inputName: string): unknown {
  if (!node?.input) return undefined;
  return node.input.required?.[inputName] ?? node.input.optional?.[inputName];
}

/** `[["a","b"], {...}]` (or a bare string list) -> ["a","b"]; anything else -> undefined.
 *  An empty list is a valid enum with zero options, not "no constraint". */
export function enumOptions(spec: unknown): string[] | undefined {
  if (!Array.isArray(spec)) return undefined;
  const list = Array.isArray(spec[0]) ? spec[0] : spec;
  if (!list.every((item) => typeof item === "string")) return undefined;
  return list as string[];
}

function looksLikeModelFile(value: string): boolean {
  return MODEL_EXTS.has(path.extname(value).toLowerCase());
}

/** Every model file reference in a workflow, even when the node class is unknown. */
export function workflowModelRefs(workflow: WorkflowLike): ModelRef[] {
  const refs: ModelRef[] = [];
  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node || typeof node !== "object") continue;
    const classType = String(node.class_type ?? "");
    for (const [inputName, value] of Object.entries(node.inputs ?? {})) {
      if (typeof value !== "string" || !value.trim()) continue;
      if (!looksLikeModelFile(value) && !modelCategoryForInput(inputName, classType)) continue;
      refs.push({
        value,
        inputName,
        nodeId,
        classType,
        category: modelCategoryForInput(inputName, classType) ?? inferModelCategory(value),
      });
    }
  }
  return refs;
}

/**
 * Static preflight of an API-format workflow against the node classes and
 * model files a ComfyUI install actually has. Pure function: no network.
 */
export function validateWorkflow(
  workflow: WorkflowLike,
  objectInfo: ComfyObjectInfo,
  modelIndex: ModelIndex,
): ValidationReport {
  const missingNodes = new Map<string, Set<string>>();
  const missingModels = new Map<string, MissingModel>();
  const warnings: string[] = [];

  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node || typeof node !== "object") {
      warnings.push(`节点 ${nodeId} 不是对象，已忽略`);
      continue;
    }
    const classType = String(node.class_type ?? "").trim();
    if (!classType) {
      warnings.push(`节点 ${nodeId} 缺少 class_type`);
      continue;
    }
    const spec = objectInfo[classType];
    if (!spec) {
      const ids = missingNodes.get(classType) ?? new Set<string>();
      ids.add(nodeId);
      missingNodes.set(classType, ids);
    }
    for (const [inputName, value] of Object.entries(node.inputs ?? {})) {
      if (typeof value !== "string" || !value.trim()) continue;
      const options = spec ? enumOptions(inputSpec(spec, inputName)) : undefined;
      const mappedCategory = modelCategoryForInput(inputName, classType);
      const isModel = looksLikeModelFile(value) || Boolean(mappedCategory);

      if (options && !options.includes(value)) {
        if (!isModel) {
          warnings.push(
            `节点 ${nodeId} (${classType}).${inputName} = "${value}" 不在可选值中（可选: ${options.slice(0, 10).join(", ")}${options.length > 10 ? " …" : ""}）`,
          );
          continue;
        }
        addMissingModel(missingModels, modelIndex, {
          value,
          inputName,
          nodeId,
          classType,
          category: mappedCategory ?? inferModelCategory(value, inputName, classType),
        });
        continue;
      }
      if (!options && isModel) {
        addMissingModel(missingModels, modelIndex, {
          value,
          inputName,
          nodeId,
          classType,
          category: mappedCategory ?? inferModelCategory(value, inputName, classType),
        });
      }
    }
  }

  const nodes: MissingNode[] = [...missingNodes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([classType, ids]) => {
      const pack: NodePack | undefined = findNodePack(classType);
      return {
        classType,
        nodeIds: [...ids].sort(),
        ...(pack ? { nodePack: { name: pack.name, repo: pack.repo } } : {}),
      };
    });

  return {
    ok: nodes.length === 0 && missingModels.size === 0,
    nodeCount: Object.keys(workflow).length,
    missingNodes: nodes,
    missingModels: [...missingModels.values()],
    warnings: warnings.slice(0, 20),
  };
}

function addMissingModel(
  missing: Map<string, MissingModel>,
  modelIndex: ModelIndex,
  ref: Omit<MissingModel, "suggestedDir" | "installedAlternatives">,
): void {
  if (findInstalledModel(modelIndex, ref.category, ref.value)) return;
  const key = `${ref.category}:${ref.value}`;
  if (missing.has(key)) return;
  missing.set(key, {
    ...ref,
    suggestedDir: `models/${ref.category}`,
    installedAlternatives: installedAlternatives(modelIndex, ref.category),
  });
}
