import { Hono } from "hono";
import type { Bindings } from "../marketplace/types";
import { getIdentity, isResponse, requireCreator, requireUser, type Identity } from "../marketplace/auth";
import {
  TEMPLATE_BUNDLE_FORMAT_VERSION,
  validateUploadBody,
  type TemplateBundleSkill,
  type TemplateManifest,
} from "./manifest";

interface StoredTemplate extends Record<string, unknown> {
  id: string;
  name: string;
  timeline?: Record<string, unknown>;
  manifest?: TemplateManifest;
  status?: string;
  creatorId?: string;
  createdBy?: string;
  reviewedBy?: string;
  reviewedAt?: number;
  reviewNote?: string;
  reviewDecision?: "approved" | "rejected";
  publishedAt?: number;
  publishedBy?: string;
  previewKey?: string | null;
  previewUrl?: string | null;
  skills?: Array<TemplateBundleSkill & { key: string }>;
}

const templateKey = (id: string) => `${id}.json`;
const previewKey = (id: string) => `previews/${id}.png`;
const skillKey = (id: string, path: string) => `template-skills/${id}/${path.replace(/^skills\//, "")}`;

function isReviewerHeader(value: string | undefined): boolean {
  return Boolean(value && value !== "0" && value.toLowerCase() !== "false");
}

function requireReviewer(c: Parameters<typeof requireUser>[0]): (Identity & { reviewerId: string }) | Response {
  const identity = requireUser(c);
  if (isResponse(identity)) return identity;
  const header = c.req.header("x-reviewer");
  if (!isReviewerHeader(header)) {
    return c.json({ error: "reviewer_required" }, 403);
  }
  const reviewerId = header === "1" || header?.toLowerCase() === "true" ? identity.userId : header!;
  return { ...identity, reviewerId };
}

function templateStatus(record: StoredTemplate): string {
  return typeof record.status === "string" ? record.status : "published";
}

function canAccessUnpublished(c: Parameters<typeof requireUser>[0], record: StoredTemplate): boolean {
  if (isReviewerHeader(c.req.header("x-reviewer"))) return true;
  const identity = getIdentity(c);
  return Boolean(identity && record.creatorId && identity.creatorId === record.creatorId);
}

function summarize(id: string, data: StoredTemplate) {
  return {
    id,
    name: data.name,
    category: data.category,
    description: data.description,
    thumbnailUrl: data.thumbnailUrl,
    previewUrl: data.previewUrl ?? (data.previewKey ? `/templates/${id}/preview` : undefined),
    placeholderCount: Array.isArray(data.placeholders) ? data.placeholders.length : 0,
    duration:
      data.timeline && typeof data.timeline === "object"
        ? (data.timeline as Record<string, unknown>).duration ?? 0
        : 0,
    createdAt: data.createdAt,
    tags: data.tags,
    author: data.author,
    version: data.version,
    status: templateStatus(data),
  };
}

async function readRecord(bucket: R2Bucket, id: string): Promise<StoredTemplate | null> {
  const object = await bucket.get(templateKey(id));
  if (!object) return null;
  return (await object.json()) as StoredTemplate;
}

async function putRecord(bucket: R2Bucket, id: string, record: StoredTemplate): Promise<void> {
  await bucket.put(templateKey(id), JSON.stringify(record, null, 2), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: {
      name: String(record.name ?? ""),
      category: String(record.category ?? "custom"),
      author: String(record.author ?? "anonymous"),
      status: templateStatus(record),
      creatorId: String(record.creatorId ?? ""),
    },
  });
}

async function listRecords(bucket: R2Bucket, cursor?: string) {
  const listed = await bucket.list({ limit: 100, cursor: cursor || undefined });
  const keys = listed.objects
    .map((obj) => obj.key)
    .filter((key) => key.endsWith(".json") && !key.includes("/"));
  const records = await Promise.all(
    keys.map(async (key) => {
      const object = await bucket.get(key);
      if (!object) return null;
      const data = (await object.json()) as StoredTemplate;
      return { id: key.replace(/\.json$/, ""), data };
    }),
  );
  return {
    records: records.filter((entry): entry is { id: string; data: StoredTemplate } => entry !== null),
    cursor: listed.truncated ? (listed as { cursor?: string }).cursor : undefined,
    truncated: listed.truncated,
  };
}

const templates = new Hono<{ Bindings: Bindings }>();

templates.get("/templates", async (c) => {
  const bucket = c.env.TEMPLATES_BUCKET;
  const { cursor, status: statusQuery } = c.req.query();
  const mine = c.req.query("mine") === "1";
  const needsAuth = mine || (Boolean(statusQuery) && statusQuery !== "published");

  let identity: Identity | null = null;
  if (needsAuth) {
    const authed = requireCreator(c);
    if (isResponse(authed)) return authed;
    identity = authed;
  }

  try {
    const { records, cursor: nextCursor, truncated } = await listRecords(bucket, cursor);
    const filtered = records.filter(({ data }) => {
      const status = templateStatus(data);
      if (needsAuth && identity) {
        if (data.creatorId !== identity.creatorId) return false;
        if (statusQuery && status !== statusQuery) return false;
        return true;
      }
      return status === "published";
    });
    return c.json({
      templates: filtered.map(({ id, data }) => summarize(id, data)),
      cursor: nextCursor,
      truncated,
    });
  } catch (error) {
    console.error("List templates error:", error);
    return c.json({ error: "Failed to list templates" }, 500);
  }
});

async function listPublishedTemplates(bucket: R2Bucket) {
  const { records } = await listRecords(bucket);
  return records.filter(({ data }) => templateStatus(data) === "published");
}

templates.get("/templates/scriptable", async (c) => {
  try {
    const published = await listPublishedTemplates(c.env.TEMPLATES_BUCKET);
    return c.json({ templates: published.map(({ data }) => data) });
  } catch (error) {
    console.error("List scriptable templates error:", error);
    return c.json({ error: "Failed to list templates" }, 500);
  }
});

templates.get("/templates/scriptable/:id", async (c) => {
  try {
    const record = await readRecord(c.env.TEMPLATES_BUCKET, c.req.param("id"));
    if (!record || templateStatus(record) !== "published") {
      return c.json({ error: "Template not found" }, 404);
    }
    return c.json(record);
  } catch (error) {
    console.error("Get scriptable template error:", error);
    return c.json({ error: "Failed to get template" }, 500);
  }
});

templates.get("/templates/:id", async (c) => {
  const id = c.req.param("id");
  try {
    const record = await readRecord(c.env.TEMPLATES_BUCKET, id);
    if (!record) return c.json({ error: "Template not found" }, 404);
    if (templateStatus(record) !== "published" && !canAccessUnpublished(c, record)) {
      return c.json({ error: "Template not found" }, 404);
    }
    return c.json(record);
  } catch (error) {
    console.error("Get template error:", error);
    return c.json({ error: "Failed to get template" }, 500);
  }
});

templates.get("/templates/:id/preview", async (c) => {
  const id = c.req.param("id");
  try {
    const record = await readRecord(c.env.TEMPLATES_BUCKET, id);
    if (!record) return c.json({ error: "Template not found" }, 404);
    const published = templateStatus(record) === "published";
    if (!published && !canAccessUnpublished(c, record)) {
      return c.json({ error: "Template not found" }, 404);
    }
    const key = record.previewKey || previewKey(id);
    const object = await c.env.TEMPLATES_BUCKET.get(key);
    if (!object) return c.json({ error: "Preview not found" }, 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType || "image/png",
        "Cache-Control": published ? "public, max-age=3600" : "private, no-store",
      },
    });
  } catch (error) {
    console.error("Get template preview error:", error);
    return c.json({ error: "Failed to get template preview" }, 500);
  }
});

templates.post("/templates", async (c) => {
  const identity = requireCreator(c);
  if (isResponse(identity)) return identity;
  const bucket = c.env.TEMPLATES_BUCKET;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = validateUploadBody(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const { manifest, template, previewBytes, skills, legacy } = parsed;
  const templateId = manifest.id;
  const key = templateKey(templateId);

  try {
    const existing = await bucket.get(key);
    if (existing) {
      return c.json({ error: "Template with this ID already exists" }, 409);
    }

    const now = Date.now();
    const storedSkills = skills.map((skill) => ({ ...skill, key: skillKey(templateId, skill.path) }));
    const record: StoredTemplate = {
      ...template,
      id: templateId,
      name: typeof template.name === "string" ? template.name : manifest.title,
      description: typeof template.description === "string" ? template.description : manifest.description,
      category: typeof template.category === "string" ? template.category : manifest.category || "custom",
      tags: Array.isArray(template.tags) ? template.tags : manifest.tags,
      author:
        typeof template.author === "string" && template.author.trim()
          ? template.author
          : manifest.author || identity.handle || "anonymous",
      version: typeof template.version === "string" ? template.version : manifest.version,
      createdAt: typeof template.createdAt === "number" || typeof template.createdAt === "string" ? template.createdAt : now,
      modifiedAt: now,
      manifest: { ...manifest, schemaVersion: manifest.schemaVersion ?? 1 },
      status: "draft",
      creatorId: identity.creatorId,
      createdBy: identity.userId,
      previewKey: previewBytes ? previewKey(templateId) : null,
      previewUrl: previewBytes ? `/templates/${templateId}/preview` : null,
      skills: storedSkills,
    };

    if (previewBytes) {
      await bucket.put(previewKey(templateId), previewBytes, {
        httpMetadata: { contentType: "image/png" },
      });
    }
    for (const skill of storedSkills) {
      await bucket.put(skill.key, skill.content, {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      });
    }
    await putRecord(bucket, templateId, record);

    return c.json(
      {
        success: true,
        id: templateId,
        status: "draft",
        legacy,
        message: "Template uploaded successfully as draft",
      },
      201,
    );
  } catch (error) {
    console.error("Upload template error:", error);
    return c.json({ error: "Failed to upload template" }, 500);
  }
});

templates.post("/templates/:id/review", async (c) => {
  const reviewer = requireReviewer(c);
  if (isResponse(reviewer)) return reviewer;
  const id = c.req.param("id");
  const bucket = c.env.TEMPLATES_BUCKET;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const decision = body.decision ?? "approve";
  if (decision !== "approve" && decision !== "reject") {
    return c.json({ error: "decision must be approve or reject" }, 400);
  }
  const note = typeof body.note === "string" ? body.note : undefined;

  try {
    const record = await readRecord(bucket, id);
    if (!record) return c.json({ error: "Template not found" }, 404);
    const current = templateStatus(record);
    if (current === "published") {
      return c.json({ error: "invalid_transition", status: current }, 409);
    }
    const now = Date.now();
    if (decision === "approve") {
      if (current !== "draft") {
        return c.json({ error: "invalid_transition", status: current }, 409);
      }
      record.status = "reviewed";
      record.reviewDecision = "approved";
    } else {
      record.status = "draft";
      record.reviewDecision = "rejected";
    }
    record.reviewedBy = reviewer.reviewerId;
    record.reviewedAt = now;
    record.reviewNote = note;
    record.modifiedAt = now;
    await putRecord(bucket, id, record);
    return c.json({
      success: true,
      id,
      status: record.status,
      reviewDecision: record.reviewDecision,
      reviewedBy: record.reviewedBy,
      reviewedAt: now,
      reviewNote: note,
    });
  } catch (error) {
    console.error("Review template error:", error);
    return c.json({ error: "Failed to review template" }, 500);
  }
});

templates.post("/templates/:id/publish", async (c) => {
  const reviewer = requireReviewer(c);
  if (isResponse(reviewer)) return reviewer;
  const id = c.req.param("id");
  try {
    const record = await readRecord(c.env.TEMPLATES_BUCKET, id);
    if (!record) return c.json({ error: "Template not found" }, 404);
    const current = templateStatus(record);
    if (current !== "reviewed") {
      return c.json({ error: "invalid_transition", status: current }, 409);
    }
    const now = Date.now();
    record.status = "published";
    record.publishedBy = reviewer.reviewerId;
    record.publishedAt = now;
    record.modifiedAt = now;
    await putRecord(c.env.TEMPLATES_BUCKET, id, record);
    return c.json({
      success: true,
      id,
      status: "published",
      publishedBy: reviewer.reviewerId,
      publishedAt: now,
    });
  } catch (error) {
    console.error("Publish template error:", error);
    return c.json({ error: "Failed to publish template" }, 500);
  }
});

templates.delete("/templates/:id", async (c) => {
  const id = c.req.param("id");
  if (id.startsWith("builtin-")) {
    return c.json({ error: "Cannot delete built-in templates" }, 403);
  }
  const identity = requireCreator(c);
  if (isResponse(identity)) return identity;
  const bucket = c.env.TEMPLATES_BUCKET;

  try {
    const record = await readRecord(bucket, id);
    if (record && typeof record.creatorId === "string" && record.creatorId !== identity.creatorId) {
      return c.json({ error: "Forbidden" }, 403);
    }
    await bucket.delete(templateKey(id));
    await bucket.delete(previewKey(id));
    if (record && Array.isArray(record.skills)) {
      for (const skill of record.skills) {
        if (skill && typeof skill.key === "string") await bucket.delete(skill.key);
      }
    }
    return c.json({ success: true, message: "Template deleted successfully" });
  } catch (error) {
    console.error("Delete template error:", error);
    return c.json({ error: "Failed to delete template" }, 500);
  }
});

export { templates, TEMPLATE_BUNDLE_FORMAT_VERSION };
export default templates;
