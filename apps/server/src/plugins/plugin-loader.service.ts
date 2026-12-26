import { Injectable, Logger } from "@nestjs/common";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { validateManifest } from "@openreel/plugin-sdk";
import type { OpenReelPlugin, PluginAction, PluginContext, PluginManifest, PluginPermission } from "@openreel/plugin-sdk";
import { loadPluginSkillFiles, setPluginSkills, clearPluginSkills } from "../llm/skill-loader";
import { VideogenRegistry, PublishRegistry, TtsRegistry, type LocalVideogenAdapter } from "../registry/registry.module";
import type { VideogenClip, VideogenScenePlan, VideogenInputValues } from "@openreel/plugin-sdk";
import { SettingsService } from "../config/settings.module";
import { decryptJsonSafe, encryptJson } from "../config/secret-box";
import { DatabaseService } from "../database/database.module";

export interface PluginMcpInfo {
  path: string;
  valid: boolean;
  manifest?: unknown;
  error?: string;
}

export interface InstalledPluginInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  capabilities: string[];
  permissions?: PluginPermission[];
  categories?: string[];
  actions?: PluginAction[];
  skills?: string[];
  mcp?: PluginMcpInfo;
  settings?: Array<{ key: string; label: string; type: string; required?: boolean; options?: Array<{ label: string; value: string }> }>;
  enabled: boolean;
  valid: boolean;
  error?: string;
  dir: string;
}

interface Registration {
  manifestId: string;
  kind: "publish" | "tts" | "videogen";
  adapterId: string;
}

/** Materializes plugin adapters into the server registries. */
@Injectable()
export class PluginLoaderService {
  private readonly logger = new Logger(PluginLoaderService.name);
  private readonly loaded = new Map<string, OpenReelPlugin>();
  private readonly registrations = new Map<string, Registration[]>();

  constructor(
    public readonly settings: SettingsService,
    private readonly db: DatabaseService,
    private readonly videogen: VideogenRegistry,
    private readonly tts: TtsRegistry,
    private readonly publish: PublishRegistry,
  ) {}

  get dir(): string {
    return this.settings.settings.pluginDir;
  }

  async listInstalled(): Promise<InstalledPluginInfo[]> {
    const out: InstalledPluginInfo[] = [];
    const root = this.dir;
    if (!existsSync(root)) return out;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
      const dir = path.join(root, entry.name);
      const manifestPath = path.join(dir, "manifest.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
        const manifest = validateManifest(raw);
        out.push({
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
          capabilities: manifest.capabilities,
          ...(manifest.permissions ? { permissions: manifest.permissions } : {}),
          ...(manifest.categories ? { categories: manifest.categories } : {}),
          ...(manifest.actions ? { actions: manifest.actions } : {}),
          ...(manifest.skills ? { skills: manifest.skills } : {}),
          ...(manifest.mcp ? { mcp: this.readMcpInfo(dir, manifest.mcp) } : {}),
          settings: manifest.settings?.map((s) => ({ key: s.key, label: s.label, type: s.type, required: s.required, options: s.options })),
          enabled: await this.isEnabled(manifest.id),
          valid: true,
          error: this.errors.get(manifest.id),
          dir,
        });
      } catch (err) {
        out.push({
          id: entry.name,
          name: entry.name,
          version: "-",
          capabilities: [],
          enabled: false,
          valid: false,
          error: String((err as Error)?.message ?? err),
          dir,
        });
      }
    }
    return out;
  }

  private errors = new Map<string, string>();

  /** Read a plugin's `mcp.json` for display only (no automatic connection). */
  private readMcpInfo(pluginDir: string, relativePath: string): PluginMcpInfo {
    const absolute = path.resolve(pluginDir, relativePath);
    if (!absolute.startsWith(path.resolve(pluginDir) + path.sep)) {
      return { path: relativePath, valid: false, error: "mcp 路径越界" };
    }
    if (!existsSync(absolute)) {
      return { path: relativePath, valid: false, error: "mcp 清单文件不存在" };
    }
    try {
      const manifest = JSON.parse(readFileSync(absolute, "utf8")) as unknown;
      return { path: relativePath, valid: true, manifest };
    } catch (err) {
      return { path: relativePath, valid: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async isEnabled(manifestId: string): Promise<boolean> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT enabled FROM plugin_state WHERE manifest_id = ?",
      [manifestId],
    );
    if (!row) return true;
    return Number(row.enabled) !== 0;
  }

  async setEnabled(manifestId: string, enabled: boolean): Promise<void> {
    await this.db.run(
      "INSERT INTO plugin_state (manifest_id, enabled, credentials, updated_at) VALUES (?, ?, '{}', ?) ON CONFLICT(manifest_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
      [manifestId, Number(enabled), this.db.now()],
    );
  }

  async setPluginCredentials(manifestId: string, values: Record<string, unknown>): Promise<void> {
    await this.db.run(
      "INSERT INTO plugin_state (manifest_id, enabled, credentials, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(manifest_id) DO UPDATE SET credentials = excluded.credentials, updated_at = excluded.updated_at",
      [manifestId, encryptJson(values ?? {}, this.settings.settings.secret), this.db.now()],
    );
  }

  async loadAll(): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }> {
    const loaded: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const info of await this.listInstalled()) {
      if (!info.valid) continue;
      try {
        await this.loadOne(info.dir, info.enabled);
        loaded.push(info.id);
      } catch (err) {
        const id = info.id;
        const error = String((err as Error)?.message ?? err);
        this.errors.set(id, error);
        failed.push({ id, error });
        this.logger.warn(`plugin ${id} failed to load: ${error}`);
      }
    }
    return { loaded, failed };
  }

  async loadOne(pluginDir: string, enabledDefault = true): Promise<void> {
    const manifest = validateManifest(JSON.parse(readFileSync(path.join(pluginDir, "manifest.json"), "utf8")));
    for (const action of manifest.actions ?? []) {
      if (action.run?.script && !existsSync(path.resolve(pluginDir, action.run.script))) {
        throw new Error(`action ${action.id} 脚本不存在: ${action.run.script}`);
      }
    }
    const entry = this.pickEntry(pluginDir);
    if (!entry) throw new Error(`缺少入口文件 index.cjs / index.js（目录 ${pluginDir}）`);
    let plugin: OpenReelPlugin | null;
    if (path.extname(entry) === ".cjs") {
      const { createRequire } = await import("node:module");
      const req = createRequire(path.join(__dirname, "noop.js"));
      const mod = req(entry) as Record<string, unknown> & { default?: unknown };
      plugin = ((mod?.default ?? mod) ?? null) as OpenReelPlugin | null;
    } else {
      const mod = (await import(pathToFileURL(entry).href)) as { default?: unknown };
      plugin = ((mod?.default ?? mod) ?? null) as OpenReelPlugin | null;
    }
    if (!plugin || typeof plugin.adapters !== "function") {
      throw new Error("插件入口必须导出 OpenReelPlugin（含 adapters(ctx)）");
    }
    const enabled = (await this.isEnabled(manifest.id)) && enabledDefault;
    const ctx = await this.buildContext(manifest, enabled, pluginDir);

    const adapters = await plugin.adapters(ctx);
    if (enabled) {
      if (adapters.publish) {
        this.publish.register(adapters.publish);
        this.track(manifest.id, { manifestId: manifest.id, kind: "publish", adapterId: adapters.publish.id });
      }
      if (adapters.tts) {
        this.tts.register(adapters.tts);
        this.track(manifest.id, { manifestId: manifest.id, kind: "tts", adapterId: adapters.tts.id });
      }
      if (adapters.videogen) {
        this.videogen.register(this.wrapVideogen(adapters.videogen, ctx));
        this.track(manifest.id, { manifestId: manifest.id, kind: "videogen", adapterId: "wrapped" });
      }
    }
    if (enabled) {
      const pluginSkills = loadPluginSkillFiles(pluginDir, manifest.id, manifest.skills);
      setPluginSkills(manifest.id, pluginSkills.skills, pluginSkills.warnings);
    } else {
      clearPluginSkills(manifest.id);
    }
    this.errors.delete(manifest.id);
    this.loaded.set(manifest.id, plugin);
    this.logger.log(`插件加载完成: ${manifest.id} (${manifest.capabilities.join(",")}) enabled=${enabled}`);
  }

  track(manifestId: string, reg: Registration): void {
    const list = this.registrations.get(manifestId) ?? [];
    list.push(reg);
    this.registrations.set(manifestId, list);
  }

  /** Remove adapters of a plugin from registries (disable/unload). */
  unload(manifestId: string): void {
    for (const reg of this.registrations.get(manifestId) ?? []) {
      if (reg.kind === "publish") this.publish.remove(reg.adapterId);
      if (reg.kind === "tts") this.tts.remove(reg.adapterId);
      if (reg.kind === "videogen") this.videogen.remove(reg.adapterId);
    }
    this.registrations.delete(manifestId);
    this.loaded.delete(manifestId);
    clearPluginSkills(manifestId);
  }

  async disable(manifestId: string): Promise<void> {
    await this.setEnabled(manifestId, false);
    this.unload(manifestId);
  }

  async enable(manifestId: string): Promise<void> {
    await this.setEnabled(manifestId, true);
    const info = (await this.listInstalled()).find((i) => i.id === manifestId);
    if (!info || !info.valid) throw new Error(`插件无效或未安装: ${manifestId}`);
    this.unload(manifestId);
    await this.loadOne(info.dir, true);
  }

  private wrapVideogen(adapter: import("@openreel/plugin-sdk").VideogenAdapter, ctx: PluginContext): LocalVideogenAdapter {
    return {
      id: adapter.id,
      label: adapter.label,
      // Extract spec from the adapter, compatible with ComfyUI node pattern
      spec: (adapter as any).spec || { id: adapter.id, label: adapter.label, type: "video", priority: 0, tags: [] },
      async generateScene(scene: VideogenScenePlan, options: { outDir: string; width: number; height: number; fps: number; voiceId?: string }): Promise<VideogenClip> {
        const values: VideogenInputValues = { ...(ctx.credentials as VideogenInputValues) };
        return adapter.generateScene(scene, { outDir: options.outDir, values, width: options.width, height: options.height, fps: options.fps }, ctx, { onProgress: () => {} });
      },
    };
  }

  async buildContext(manifest: PluginManifest, enabled: boolean, _dir: string): Promise<PluginContext> {
    const slug = manifest.id;
    const logger = {
      debug(msg: string, meta?: unknown) { console.debug(`[plugin ${slug}]`, msg, meta ?? ""); },
      info(msg: string, meta?: unknown) { console.info(`[plugin ${slug}]`, msg, meta ?? ""); },
      warn(msg: string, meta?: unknown) { console.warn(`[plugin ${slug}]`, msg, meta ?? ""); },
      error(msg: string, meta?: unknown) { console.error(`[plugin ${slug}]`, msg, meta ?? ""); },
    };
    const readCredentials = async (): Promise<Record<string, unknown>> => {
      const readRow = async (key: string): Promise<Record<string, unknown>> => {
        const row = await this.db.get<Record<string, unknown>>(
          "SELECT credentials FROM plugin_state WHERE manifest_id = ?",
          [key],
        );
        if (!row) return {};
        return decryptJsonSafe(String(row.credentials ?? ""), this.settings.settings.secret, (err) =>
          this.logger.warn(`凭据无法解密（${key}）：${err.message}`),
        );
      };
      // match PublishStateService merging: tokens persisted via ctx.store live
      // under the plain id; Plugin Center form rows live under connector:<id>.
      return { ...(await readRow(slug)), ...(await readRow(`connector:${slug}`)) };
    };
    const writeCredentials = async (values: Record<string, unknown>): Promise<void> => {
      await this.db.run(
        "INSERT INTO plugin_state (manifest_id, enabled, credentials, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(manifest_id) DO UPDATE SET credentials = excluded.credentials, updated_at = excluded.updated_at",
        [slug, encryptJson(values, this.settings.settings.secret), this.db.now()],
      );
    };
    // Seed settings defaults: env OPENREEL_PLUGIN_<ID>_<FIELD> > store defaults.
    const seed: Record<string, unknown> = {
      ...(await readCredentials()),
    };
    for (const field of manifest.settings ?? []) {
      const envKey = `OPENREEL_PLUGIN_${slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${field.key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      const envValue = process.env[envKey];
      if (envValue !== undefined) {
        seed[field.key] = envValue;
      } else if (seed[field.key] === undefined && field.default !== undefined) {
        seed[field.key] = field.default;
      }
    }
    if (Object.keys(await readCredentials()).length !== Object.keys(seed).length) {
      await writeCredentials(seed);
    }
    const dataDir = this.settings.settings.dataDir;

    return {
      manifest,
      enabled,
      logger,
      credentials: seed,
      config: {
        dataDir: this.settings.settings.dataDir,
        serverUrl: `http://localhost:${this.settings.settings.port}`,
        port: this.settings.settings.port,
        secret: this.settings.settings.secret,
      },
      store: {
        async get<T = unknown>(key: string): Promise<T | null> {
          const cs = await readCredentials();
          return (cs[key] as T) ?? null;
        },
        async set<T = unknown>(key: string, value: T): Promise<void> {
          const cs = await readCredentials();
          cs[key] = value;
          await writeCredentials(cs);
        },
        async delete(key: string): Promise<void> {
          const cs = await readCredentials();
          delete cs[key];
          await writeCredentials(cs);
        },
        async getCredentials(): Promise<Record<string, unknown>> {
          return readCredentials();
        },
        async setCredentials(values: Record<string, unknown>): Promise<void> {
          await writeCredentials(values);
        },
      },
      workspace: {
        async scratchDir(): Promise<string> {
          const dir = path.join(dataDir, "plugins", slug);
          mkdirSync(dir, { recursive: true });
          return dir;
        },
      },
      http: {
        async fetch(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response> {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), init?.timeoutMs ?? 30000);
          try {
            const { timeoutMs: _ignored, ...rest } = init ?? {};
            void _ignored;
            return await fetch(url, {
              ...rest,
              signal: controller.signal,
              headers: { "User-Agent": "OpenReel-Server", ...(rest.headers ?? {}) },
            });
          } finally {
            clearTimeout(timer);
          }
        },
      },
    };
  }

  private pickEntry(dir: string): string | null {
    // .cjs first: the ts-node CJS host is the primary runtime; native ESM hosts fall back import() below
    for (const name of ["index.cjs", "index.mjs", "index.js", "dist/index.cjs", "dist/index.mjs", "dist/index.js"]) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
}
