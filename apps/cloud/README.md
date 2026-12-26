# OpenReel Cloud API

Cloudflare Worker API for OpenReel community templates and sharing. Template format and lifecycle spec: `docs/template-format.md`.

## Features

- **Template Storage**: Upload template bundles to Cloudflare R2 (initial status `draft`)
- **Review Lifecycle**: `draft` → `reviewed` → `published` with reviewer audit fields
- **Template Listing**: Public listing only exposes `published` templates; creators can list their own drafts
- **Preview Images**: PNG previews stored in R2 and served via `/templates/:id/preview`
- **Template Deletion**: Creators can delete their own templates (built-ins protected)
- **Share Links**: Temporary share uploads

## Setup

### 1. Create R2 Bucket

```bash
cd apps/cloud
npx wrangler r2 bucket create openreel-templates
```

### 2. Deploy Worker

```bash
npm run deploy
```

## API Endpoints

### GET `/`
Get API information and available endpoints.

### GET `/templates`
List published templates. Legacy records without `status` are treated as published.

**Query Parameters:**
- `cursor` (optional): Pagination cursor
- `status` (optional): `draft` / `reviewed` / `published` (draft/reviewed require creator auth and return only your own records)
- `mine=1` (optional): Return all of your own records regardless of status (requires creator auth)

### GET `/templates/:id`
Get a template record. Drafts/reviewed templates are visible only to their creator (auth headers) or a reviewer (`X-Reviewer`).

### GET `/templates/:id/preview`
Get the PNG preview image (same visibility rules as above).

### GET `/templates/scriptable` and GET `/templates/scriptable/:id`
Published templates for the Web template gallery (`TemplateGallery`).

### POST `/templates`
Upload a template bundle (or legacy bare Template JSON) as a `draft`.

Requires creator identity headers (`X-User-Id` / `Authorization: Bearer <userId>`, optional `X-Creator-Id`, `X-Creator-Handle`). Body: bundle `{ formatVersion: 1, manifest, template, preview?, skills? }` — see `docs/template-format.md`. Returns `201` with `{ success: true, id, status: "draft" }`; duplicate ID returns `409`; invalid manifest/template/preview returns `400`.

### POST `/templates/:id/review`
Requires authenticated user plus `X-Reviewer` header. Body `{ "decision": "approve" | "reject", "note?": "..." }`. `approve` moves `draft` → `reviewed`; `reject` returns to `draft` with note. Records `reviewedBy`, `reviewedAt`, `reviewNote`. Published templates cannot be re-reviewed (`409`).

### POST `/templates/:id/publish`
Requires authenticated user plus `X-Reviewer` header. Only `reviewed` → `published`; other states return `409`. Records `publishedBy` / `publishedAt`.

### DELETE `/templates/:id`
Requires creator identity and ownership. Built-in IDs (`builtin-*`) return `403`. Deletes the template record, preview and bundled skill files.

### POST `/shares`, GET `/shares/:id`, GET `/shares/:id/download`
Temporary share uploads and downloads stored in `SHARES_BUCKET`.

### GET `/health`
Health check endpoint: `{ "status": "healthy", "timestamp": 1234567890 }`.

## R2 Configuration

- Template records: `<id>.json`
- Previews: `previews/<id>.png`
- Template skills: `template-skills/<id>/<relative-path>`
- Shares: `shares/<shareId>` in `SHARES_BUCKET`

## Security Notes

- Built-in templates (`builtin-*` IDs) cannot be deleted.
- Uploads require creator auth and start as `draft`; public list/get only expose `published` records.
- Template bundle validation requires `manifest.id === template.id`, required manifest fields (id/title/version/aspect/source/license), PNG preview when declared, and safe `skills/*.md` paths.
- CORS allows localhost and OpenReel domains only; allowed request headers include `X-User-Id`, `X-Creator-Id`, `X-Creator-Handle`, `X-Reviewer`.
