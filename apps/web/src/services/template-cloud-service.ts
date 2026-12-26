import type {
  Template,
  TemplateSummary,
  ScriptableTemplate,
} from "@openreel/core";

import { OPENREEL_CLOUD_URL } from "../config/api-endpoints";

const CLOUD_API_URL = OPENREEL_CLOUD_URL;

export interface CloudTemplate extends TemplateSummary {
  author?: string;
  status?: "draft" | "reviewed" | "published";
  previewUrl?: string;
}

export interface TemplateManifest {
  schemaVersion: 1;
  id: string;
  title: string;
  version: string;
  aspect: string;
  source: string;
  license: string;
  description?: string;
  category?: string;
  tags?: string[];
  author?: string;
  preview?: string | null;
  skills?: string[];
}

export interface TemplateBundlePayload {
  formatVersion: 1;
  manifest: TemplateManifest;
  template: Template;
  preview: null;
  skills: [];
}

function aspectFromSettings(settings?: { width?: number; height?: number }): string {
  if (!settings?.width || !settings?.height) return "16:9";
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(settings.width), Math.round(settings.height)) || 1;
  return `${Math.round(settings.width) / divisor}:${Math.round(settings.height) / divisor}`;
}

export function buildTemplateManifest(template: Template): TemplateManifest {
  return {
    schemaVersion: 1,
    id: template.id,
    title: template.name,
    version: template.version || "1.0.0",
    aspect: aspectFromSettings(template.settings),
    source: "web-editor",
    license: "user-submitted",
    description: template.description,
    category: template.category,
    tags: template.tags,
    author: template.author || "匿名",
    preview: null,
    skills: [],
  };
}

export function buildTemplateBundle(template: Template): TemplateBundlePayload {
  return {
    formatVersion: 1,
    manifest: buildTemplateManifest(template),
    template,
    preview: null,
    skills: [],
  };
}

const CLOUD_IDENTITY_STORAGE_KEY = "openreel.cloud.identity";

interface CloudIdentity {
  userId: string;
  creatorId: string;
  handle?: string;
}

function getCloudIdentity(handle?: string): CloudIdentity {
  let identity: CloudIdentity | undefined;
  try {
    const raw = globalThis.localStorage?.getItem(CLOUD_IDENTITY_STORAGE_KEY);
    if (raw) identity = JSON.parse(raw) as CloudIdentity;
  } catch {
    identity = undefined;
  }
  if (!identity?.userId || !identity?.creatorId) {
    const suffix =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    identity = { userId: `web-${suffix}`, creatorId: `creator-${suffix}` };
    try {
      globalThis.localStorage?.setItem(CLOUD_IDENTITY_STORAGE_KEY, JSON.stringify(identity));
    } catch {
      // Storage unavailable (private mode / tests): keep the ephemeral identity.
    }
  }
  if (handle) identity = { ...identity, handle };
  return identity;
}

function getCloudIdentityHeaders(handle?: string): Record<string, string> {
  const identity = getCloudIdentity(handle);
  return {
    "X-User-Id": identity.userId,
    "X-Creator-Id": identity.creatorId,
    ...(identity.handle ? { "X-Creator-Handle": identity.handle } : {}),
  };
}

export class TemplateCloudService {
  private apiUrl: string;

  constructor(apiUrl: string = CLOUD_API_URL) {
    this.apiUrl = apiUrl;
  }

  async listTemplates(): Promise<CloudTemplate[]> {
    if (!this.apiUrl) return [];
    try {
      const response = await fetch(`${this.apiUrl}/templates`);
      if (!response.ok) {
        throw new Error(`HTTP 请求错误！状态码：${response.status}`);
      }
      const data = await response.json();
      return data.templates || [];
    } catch (error) {
      console.error("Failed to list templates from cloud:", error);
      return [];
    }
  }

  async getTemplate(id: string): Promise<Template | null> {
    if (!this.apiUrl) return null;
    try {
      const response = await fetch(`${this.apiUrl}/templates/${id}`);
      if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`HTTP 请求错误！状态码：${response.status}`);
      }
      return await response.json();
    } catch (error) {
      console.error(`Failed to get template ${id} from cloud:`, error);
      return null;
    }
  }

  async uploadTemplate(
    template: Template,
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.apiUrl) {
      return { success: false, error: "未配置模板云服务（VITE_OPENREEL_CLOUD_URL）" };
    }
    try {
      const response = await fetch(`${this.apiUrl}/templates`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getCloudIdentityHeaders(template.author),
        },
        body: JSON.stringify(buildTemplateBundle(template)),
      });

      const data = await response.json();

      if (!response.ok) {
        return { success: false, error: data.error || "上传失败" };
      }

      return { success: true };
    } catch (error) {
      console.error("Failed to upload template to cloud:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "上传失败",
      };
    }
  }

  async deleteTemplate(
    id: string,
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.apiUrl) {
      return { success: false, error: "未配置模板云服务（VITE_OPENREEL_CLOUD_URL）" };
    }
    try {
      const response = await fetch(`${this.apiUrl}/templates/${id}`, {
        method: "DELETE",
        headers: getCloudIdentityHeaders(),
      });

      const data = await response.json();

      if (!response.ok) {
        return { success: false, error: data.error || "删除失败" };
      }

      return { success: true };
    } catch (error) {
      console.error(`Failed to delete template ${id} from cloud:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "删除失败",
      };
    }
  }

  async checkHealth(): Promise<boolean> {
    if (!this.apiUrl) return false;
    try {
      const response = await fetch(`${this.apiUrl}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }

  async listScriptableTemplates(): Promise<ScriptableTemplate[]> {
    if (!this.apiUrl) return [];
    try {
      const response = await fetch(`${this.apiUrl}/templates/scriptable`);
      if (!response.ok) {
        return [];
      }
      const data = await response.json();
      return data.templates || [];
    } catch (error) {
      console.error("Failed to list scriptable templates from cloud:", error);
      return [];
    }
  }

  async getScriptableTemplate(id: string): Promise<ScriptableTemplate | null> {
    if (!this.apiUrl) return null;
    try {
      const response = await fetch(`${this.apiUrl}/templates/scriptable/${id}`);
      if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`HTTP 请求错误！状态码：${response.status}`);
      }
      return await response.json();
    } catch (error) {
      console.error(
        `Failed to get scriptable template ${id} from cloud:`,
        error,
      );
      return null;
    }
  }
}

export const templateCloudService = new TemplateCloudService();
