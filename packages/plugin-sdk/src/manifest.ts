/**
 * Plugin manifest contract.
 *
 * A plugin is a directory (or npm package) containing `manifest.json` and
 * `index.js` (ESM) exporting an `OpenReelPlugin` default export.
 *
 * The NestJS server loads plugins from OPENREEL_PLUGIN_DIR (default: <repo>/plugins)
 * and each user-facing plugin contributes adapters to the server service registry.
 */

export type PluginCapability = "llm" | "tts" | "videogen" | "publish";

/** Permission strings a manifest may declare. Unknown entries are rejected. */
export type PluginPermission =
  | `net:${string}`
  | "fs:project"
  | "fs:scratch"
  | "env:read"
  | "publish:write";

export interface PluginActionRun {
  /** Relative script path inside the plugin directory. */
  script?: string;
  /** Server agent tool name to invoke. */
  tool?: string;
}

export interface PluginAction {
  id: string;
  title: string;
  description?: string;
  /** Optional JSON schema for the action input, displayed by clients. */
  inputSchema?: Record<string, unknown>;
  effect?: "read" | "write";
  run: PluginActionRun;
}

export interface PluginSettingField {
  key: string;
  label: string;
  /** Rendered as a generically editable form in the web Plugin Center. */
  type: "text" | "password" | "number" | "boolean" | "select";
  required?: boolean;
  default?: string | number | boolean;
  options?: Array<{ label: string; value: string }>;
  /** Optional placeholder / docs hint. */
  placeholder?: string;
}

export interface PluginManifest {
  id: string; // unique slug, e.g. "publish-youtube"
  name: string; // display name
  version: string; // semver
  description: string;
  author?: string;
  /** Server runtime requires matching major.minor abi; reject otherwise. */
  abi: string;
  capabilities: PluginCapability[];
  /** Credential fields the Plugin Center renders as a settings form. */
  settings?: PluginSettingField[];
  homepage?: string;
  license?: string;
  /** v2: declared capabilities (e.g. "net:api.example.com", "fs:project"). */
  permissions?: PluginPermission[];
  /** v2: declarative actions exposed by the plugin. */
  actions?: PluginAction[];
  /** v2: relative paths to plugin skills (`skills/<name>/SKILL.md`). */
  skills?: string[];
  /** v2: relative path to an MCP manifest (`mcp.json`). */
  mcp?: string;
  /** v2: UI/grouping tags for plugin catalogs. */
  categories?: string[];
  /**
   * v2: cost declaration (OpenFilm borrow). "free" runs on local resources
   * only; "generation" may call paid/cloud generation APIs. Declarative only —
   * runtime spend gates stay a human confirmation concern.
   */
  cost?: "free" | "generation";
}

/** Thrown when a plugin manifest is invalid. */
export class PluginManifestError extends Error {
  constructor(
    public readonly manifestId: string,
    issues: string[],
  ) {
    super(`Invalid manifest "${manifestId}": ${issues.join("; ")}`);
    this.name = "PluginManifestError";
  }
}

export function validateManifest(value: unknown): PluginManifest {
  const issues: string[] = [];
  const m = (value ?? {}) as Partial<PluginManifest>;
  if (typeof m.id !== "string" || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(m.id)) {
    issues.push("id must be a slug string (^[a-z0-9][a-z0-9-]{1,63}$)");
  }
  if (typeof m.name !== "string" || m.name.length < 2) {
    issues.push("name must be a non-empty string");
  }
  if (typeof m.version !== "string" || !/^\d+\.\d+\.\d+/.test(m.version)) {
    issues.push("version must be semver");
  }
  if (typeof m.abi !== "string") {
    issues.push("abi is required");
  }
  if (!Array.isArray(m.capabilities) || m.capabilities.length === 0) {
    issues.push("capabilities must be a non-empty array");
  } else {
    const allowed: PluginCapability[] = ["llm", "tts", "videogen", "publish"];
    const bad = m.capabilities.filter((c) => !allowed.includes(c));
    if (bad.length) {
      issues.push(`unknown capabilities: ${bad.join(",")}`);
    }
  }
  validateExtendedFields(m, issues);
  if (issues.length) {
    throw new PluginManifestError(String(m.id ?? "?"), issues);
  }
  return value as PluginManifest;
}

const PERMISSION_PATTERN = /^net:[a-z0-9*][a-z0-9*.:-]*$/i;
const FIXED_PERMISSIONS = new Set(["fs:project", "fs:scratch", "env:read", "publish:write"]);
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;

function isRelativeSubpath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.startsWith("/") || value.startsWith("\\") || /^[a-z]:/i.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

function validateExtendedFields(m: Partial<PluginManifest>, issues: string[]): void {
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) {
      issues.push("permissions must be an array");
    } else {
      const invalid = m.permissions.filter(
        (item) => typeof item !== "string" || !(FIXED_PERMISSIONS.has(item) || PERMISSION_PATTERN.test(item)),
      );
      if (invalid.length) issues.push(`unknown permissions: ${invalid.map(String).join(",")}`);
    }
  }
  if (m.categories !== undefined) {
    if (!Array.isArray(m.categories) || m.categories.some((item) => typeof item !== "string" || !item.trim())) {
      issues.push("categories must be an array of non-empty strings");
    }
  }
  if (m.skills !== undefined) {
    if (!Array.isArray(m.skills) || m.skills.some((item) => !isRelativeSubpath(item))) {
      issues.push("skills must be an array of relative plugin paths (no absolute or .. segments)");
    }
  }
  if (m.mcp !== undefined && !isRelativeSubpath(m.mcp)) {
    issues.push("mcp must be a relative path inside the plugin directory");
  }
  if (m.cost !== undefined && m.cost !== "free" && m.cost !== "generation") {
    issues.push('cost must be "free" or "generation"');
  }
  if (m.actions !== undefined) {
    if (!Array.isArray(m.actions)) {
      issues.push("actions must be an array");
      return;
    }
    const seen = new Set<string>();
    for (const [index, raw] of m.actions.entries()) {
      const action = (raw ?? {}) as Partial<PluginAction>;
      const label = `actions[${index}]`;
      if (typeof action.id !== "string" || !SLUG_PATTERN.test(action.id)) {
        issues.push(`${label}.id must be a slug string`);
      } else if (seen.has(action.id)) {
        issues.push(`${label}.id duplicates "${action.id}"`);
      } else {
        seen.add(action.id);
      }
      if (typeof action.title !== "string" || !action.title.trim()) {
        issues.push(`${label}.title is required`);
      }
      if (action.effect !== undefined && action.effect !== "read" && action.effect !== "write") {
        issues.push(`${label}.effect must be "read" or "write"`);
      }
      if (action.inputSchema !== undefined && (typeof action.inputSchema !== "object" || action.inputSchema === null || Array.isArray(action.inputSchema))) {
        issues.push(`${label}.inputSchema must be an object`);
      }
      if (action.description !== undefined && typeof action.description !== "string") {
        issues.push(`${label}.description must be a string`);
      }
      const run = (action.run ?? {}) as Partial<PluginActionRun>;
      const hasScript = typeof run.script === "string" && run.script.trim().length > 0;
      const hasTool = typeof run.tool === "string" && run.tool.trim().length > 0;
      if (!hasScript && !hasTool) {
        issues.push(`${label}.run requires script or tool`);
      }
      if (run.script !== undefined && !isRelativeSubpath(run.script)) {
        issues.push(`${label}.run.script must be a relative path inside the plugin directory`);
      }
    }
  }
}
