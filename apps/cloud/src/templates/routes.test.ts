import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../index";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const SEED_DIR = path.join(REPO_ROOT, "templates/seed-openreel-intro");
const PACK_SCRIPT = path.join(REPO_ROOT, "scripts/template-pack.mjs");

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

class FakeR2Bucket {
  private objects = new Map<string, StoredObject>();

  private toBytes(value: unknown): Uint8Array {
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new TextEncoder().encode(String(value));
  }

  async put(key: string, value: unknown, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }) {
    this.objects.set(key, {
      bytes: this.toBytes(value),
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    });
    return { key };
  }

  async get(key: string) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    const bytes = stored.bytes;
    return {
      key,
      size: bytes.length,
      httpMetadata: stored.httpMetadata,
      customMetadata: stored.customMetadata,
      body: new Response(bytes).body,
      arrayBuffer: async () => bytes.slice().buffer,
      text: async () => new TextDecoder().decode(bytes),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    };
  }

  async head(key: string) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return { key, size: stored.bytes.length, httpMetadata: stored.httpMetadata, customMetadata: stored.customMetadata };
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  async list(options: { limit?: number; cursor?: string; prefix?: string } = {}) {
    const prefix = options.prefix ?? "";
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const offset = options.cursor ? Number(options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const slice = keys.slice(offset, offset + limit);
    const truncated = offset + limit < keys.length;
    return {
      objects: slice.map((key) => ({ key, size: this.objects.get(key)?.bytes.length ?? 0 })),
      truncated,
      cursor: truncated ? String(offset + limit) : undefined,
    };
  }

  entries() {
    return [...this.objects.entries()].map(([key, value]) => ({
      key,
      contentType: value.httpMetadata?.contentType,
      size: value.bytes.length,
    }));
  }
}

let bucket: FakeR2Bucket;
let bundle: Record<string, unknown>;

const creatorHeaders = {
  "Content-Type": "application/json",
  "X-User-Id": "u-creator",
  "X-Creator-Id": "c-1",
  "X-Creator-Handle": "seed_creator",
};

const reviewerHeaders = {
  "Content-Type": "application/json",
  "X-User-Id": "u-reviewer",
  "X-Creator-Id": "c-reviewer",
  "X-Reviewer": "reviewer-1",
};

function env() {
  return { ENVIRONMENT: "test", TEMPLATES_BUCKET: bucket } as never;
}

function call(pathname: string, init: RequestInit = {}) {
  return app.request(pathname, init, env());
}

function jsonRequest(method: string, body: unknown, headers: Record<string, string>) {
  return { method, headers, body: JSON.stringify(body) };
}

async function uploadSeed(headers: Record<string, string> = creatorHeaders) {
  return call("/templates", jsonRequest("POST", bundle, headers));
}

beforeEach(() => {
  bucket = new FakeR2Bucket();
  const output = execFileSync(process.execPath, [PACK_SCRIPT, "pack", SEED_DIR], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  bundle = JSON.parse(output) as Record<string, unknown>;
});

describe("community template pack/upload/review/publish lifecycle", () => {
  it("packs the seed template, uploads as draft, hides it publicly, then reviews and publishes it", async () => {
    expect(bundle.formatVersion).toBe(1);
    expect((bundle.manifest as { id: string }).id).toBe("seed-openreel-intro");
    expect((bundle.preview as { contentType: string }).contentType).toBe("image/png");
    expect((bundle.skills as Array<{ path: string }>).map((skill) => skill.path)).toEqual(["skills/SKILL.md"]);

    const unauthenticated = await call("/templates", jsonRequest("POST", bundle, { "Content-Type": "application/json" }));
    expect(unauthenticated.status).toBe(401);

    const invalid = await call(
      "/templates",
      jsonRequest(
        "POST",
        { formatVersion: 1, manifest: { id: "bad-template", title: "Bad" }, template: bundle.template, preview: null },
        creatorHeaders,
      ),
    );
    expect(invalid.status).toBe(400);

    const upload = await uploadSeed();
    expect(upload.status).toBe(201);
    expect(await upload.json()).toMatchObject({ success: true, id: "seed-openreel-intro", status: "draft" });

    const duplicate = await uploadSeed();
    expect(duplicate.status).toBe(409);

    const publicList = await call("/templates");
    expect(publicList.status).toBe(200);
    expect(await publicList.json()).toMatchObject({ templates: [] });

    const publicGet = await call("/templates/seed-openreel-intro");
    expect(publicGet.status).toBe(404);

    const mine = await call("/templates?mine=1", { headers: creatorHeaders });
    expect(mine.status).toBe(200);
    const minePayload = (await mine.json()) as { templates: Array<{ id: string; status: string; previewUrl: string }> };
    expect(minePayload.templates).toHaveLength(1);
    expect(minePayload.templates[0]).toMatchObject({
      id: "seed-openreel-intro",
      status: "draft",
      previewUrl: "/templates/seed-openreel-intro/preview",
    });

    const ownerGet = await call("/templates/seed-openreel-intro", { headers: creatorHeaders });
    expect(ownerGet.status).toBe(200);
    expect(await ownerGet.json()).toMatchObject({
      id: "seed-openreel-intro",
      name: "OpenReel 通用开场",
      status: "draft",
      manifest: { id: "seed-openreel-intro", aspect: "16:9", license: "MIT" },
      timeline: { duration: 10 },
    });

    const ownerPreview = await call("/templates/seed-openreel-intro/preview", { headers: creatorHeaders });
    expect(ownerPreview.status).toBe(200);
    expect(ownerPreview.headers.get("content-type")).toContain("image/png");
    const previewBytes = new Uint8Array(await ownerPreview.arrayBuffer());
    const seedPreview = fs.readFileSync(path.join(SEED_DIR, "preview.png"));
    expect(Buffer.from(previewBytes).equals(seedPreview)).toBe(true);

    const reviewWithoutHeader = await call(
      "/templates/seed-openreel-intro/review",
      jsonRequest("POST", { decision: "approve" }, creatorHeaders),
    );
    expect(reviewWithoutHeader.status).toBe(403);

    const publishEarly = await call("/templates/seed-openreel-intro/publish", jsonRequest("POST", {}, reviewerHeaders));
    expect(publishEarly.status).toBe(409);

    const review = await call(
      "/templates/seed-openreel-intro/review",
      jsonRequest("POST", { decision: "approve", note: "checked license + preview" }, reviewerHeaders),
    );
    expect(review.status).toBe(200);
    expect(await review.json()).toMatchObject({
      success: true,
      id: "seed-openreel-intro",
      status: "reviewed",
      reviewedBy: "reviewer-1",
    });

    const reviewedPublicList = (await (await call("/templates")).json()) as { templates: unknown[] };
    expect(reviewedPublicList.templates).toEqual([]);
    expect((await call("/templates/seed-openreel-intro")).status).toBe(404);
    expect(
      (
        await call(
          "/templates/seed-openreel-intro/review",
          jsonRequest("POST", { decision: "approve" }, reviewerHeaders),
        )
      ).status,
    ).toBe(409);

    const publish = await call("/templates/seed-openreel-intro/publish", jsonRequest("POST", {}, reviewerHeaders));
    expect(publish.status).toBe(200);
    expect(await publish.json()).toMatchObject({ success: true, status: "published", publishedBy: "reviewer-1" });

    const publishedList = await call("/templates");
    expect(publishedList.status).toBe(200);
    const publishedPayload = (await publishedList.json()) as { templates: Array<Record<string, unknown>> };
    expect(publishedPayload.templates).toHaveLength(1);
    expect(publishedPayload.templates[0]).toMatchObject({
      id: "seed-openreel-intro",
      status: "published",
      previewUrl: "/templates/seed-openreel-intro/preview",
      placeholderCount: 1,
      duration: 10,
    });

    const publishedGet = await call("/templates/seed-openreel-intro");
    expect(publishedGet.status).toBe(200);
    expect(await publishedGet.json()).toMatchObject({ id: "seed-openreel-intro", status: "published" });

    const publishedPreview = await call("/templates/seed-openreel-intro/preview");
    expect(publishedPreview.status).toBe(200);
    expect(publishedPreview.headers.get("cache-control")).toContain("public");

    const scriptableList = await call("/templates/scriptable");
    expect(scriptableList.status).toBe(200);
    expect(((await scriptableList.json()) as { templates: Array<{ id: string }> }).templates.map((t) => t.id)).toEqual([
      "seed-openreel-intro",
    ]);
    const scriptableGet = await call("/templates/scriptable/seed-openreel-intro");
    expect(scriptableGet.status).toBe(200);

    const reviewAfterPublish = await call(
      "/templates/seed-openreel-intro/review",
      jsonRequest("POST", { decision: "approve" }, reviewerHeaders),
    );
    expect(reviewAfterPublish.status).toBe(409);

    const keys = bucket.entries().map((entry) => entry.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "seed-openreel-intro.json",
        "previews/seed-openreel-intro.png",
        "template-skills/seed-openreel-intro/SKILL.md",
      ]),
    );
  });

  it("records rejection notes, enforces ownership on delete, and protects builtin ids", async () => {
    expect((await uploadSeed()).status).toBe(201);

    const reject = await call(
      "/templates/seed-openreel-intro/review",
      jsonRequest("POST", { decision: "reject", note: "missing attribution" }, reviewerHeaders),
    );
    expect(reject.status).toBe(200);
    expect(await reject.json()).toMatchObject({
      status: "draft",
      reviewDecision: "rejected",
      reviewNote: "missing attribution",
      reviewedBy: "reviewer-1",
    });

    const otherCreator = { ...creatorHeaders, "X-Creator-Id": "c-other", "X-User-Id": "u-other" };
    expect((await call("/templates/seed-openreel-intro", { method: "DELETE" })).status).toBe(401);
    expect((await call("/templates/seed-openreel-intro", { method: "DELETE", headers: otherCreator })).status).toBe(403);
    expect((await call("/templates/builtin-demo", { method: "DELETE", headers: creatorHeaders })).status).toBe(403);

    const deleted = await call("/templates/seed-openreel-intro", { method: "DELETE", headers: creatorHeaders });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ success: true });
    expect((await call("/templates/seed-openreel-intro", { headers: creatorHeaders })).status).toBe(404);
    expect((await call("/templates/seed-openreel-intro/preview", { headers: creatorHeaders })).status).toBe(404);
    expect(bucket.entries().filter((entry) => entry.key.includes("seed-openreel-intro"))).toEqual([]);
  });

  it("normalizes legacy bare-template uploads into drafts with a derived manifest", async () => {
    const legacyTemplate = {
      id: "legacy-demo",
      name: "Legacy Demo",
      description: "legacy body shape",
      category: "custom",
      settings: { width: 1920, height: 1080, frameRate: 30 },
      timeline: { duration: 5, tracks: [], subtitles: [], markers: [] },
      placeholders: [],
      tags: ["legacy"],
      author: "legacy-author",
    };
    const upload = await call("/templates", jsonRequest("POST", legacyTemplate, creatorHeaders));
    expect(upload.status).toBe(201);
    expect(await upload.json()).toMatchObject({ success: true, id: "legacy-demo", status: "draft", legacy: true });

    const ownerGet = await call("/templates/legacy-demo", { headers: creatorHeaders });
    expect(ownerGet.status).toBe(200);
    expect(await ownerGet.json()).toMatchObject({
      id: "legacy-demo",
      status: "draft",
      manifest: { id: "legacy-demo", aspect: "16:9", source: "legacy-upload", license: "unspecified" },
      creatorId: "c-1",
    });
  });
});
