import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Bindings } from './marketplace/types';
import marketplace from './marketplace/marketplace';
import studio from './marketplace/studio';
import events from './marketplace/events';
import crash from './crash/routes';
import templatesRoutes from './templates/routes';

const app = new Hono<{ Bindings: Bindings }>();

app.use('/*', cors({
  origin: (origin) => {
    if (!origin) return origin;
    const ok =
      /^http:\/\/localhost:\d+$/.test(origin) ||
      origin.endsWith(".openreel-studio.pages.dev") ||
      origin === 'https://openreel-studio.pages.dev' ||
      origin.endsWith(".openreel.video") ||
      origin === 'https://app.openreel.video' ||
      origin === 'https://studio.openreel.video';
    return ok ? origin : undefined;
  },
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Bundle-ID', 'X-User-Id', 'X-Creator-Id', 'X-Creator-Handle', 'X-Reviewer'],
  maxAge: 86400,
}));

// Marketplace + Studio API (STUDIO_PLAN §34), mounted under /v1.
app.route('/v1', marketplace);
app.route('/v1', studio);
app.route('/v1', events);

// Desktop/app crash + error collection (POST /crash; guarded GET /crash).
app.route('/', crash);
// Community templates (spec: docs/template-format.md) + share links.
app.route('/', templatesRoutes);

app.get('/', (c) => {
  return c.json({
    name: 'OpenReel Cloud API',
    version: '1.0.0',
    endpoints: {
      marketplace: {
        assets: 'GET /v1/assets',
        asset: 'GET /v1/assets/:id',
        install: 'POST /v1/assets/:id/install',
        search: 'GET /v1/search?q=',
        blueprints: 'GET /v1/blueprints',
        nodelib: 'GET /v1/nodelib?abi=1.2',
      },
      studio: {
        drafts: 'POST /v1/drafts · PUT /v1/drafts/:id',
        validate: 'POST /v1/drafts/:id/validate',
        submit: 'POST /v1/drafts/:id/submit',
        review: 'POST /v1/submissions/:id/review',
      },
      events: 'POST /v1/events',
      crash: 'POST /crash',
      templates: {
        list: 'GET /templates (published only; ?status=draft|reviewed&mine=1 for own drafts)',
        get: 'GET /templates/:id',
        preview: 'GET /templates/:id/preview',
        scriptable: 'GET /templates/scriptable · GET /templates/scriptable/:id',
        upload: 'POST /templates (creator auth; starts as draft)',
        review: 'POST /templates/:id/review (X-Reviewer; draft → reviewed)',
        publish: 'POST /templates/:id/publish (X-Reviewer; reviewed → published)',
        delete: 'DELETE /templates/:id (creator owner)',
      },
    },
  });
});

app.post('/shares', async (c) => {
  const bucket = c.env.SHARES_BUCKET;

  try {
    const formData = await c.req.formData();
    const file = formData.get('file') as File | null;

    if (!file) {
      return c.json({ error: 'No file provided' }, 400);
    }

    const shareId = crypto.randomUUID();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

    await bucket.put(`shares/${shareId}`, file.stream(), {
      httpMetadata: {
        contentType: file.type || 'video/webm',
      },
      customMetadata: {
        filename: file.name,
        expiresAt: expiresAt.toString(),
        size: file.size.toString(),
      },
    });

    return c.json({
      shareId,
      shareUrl: `https://app.openreel.video/#/share/${shareId}`,
      expiresAt,
    }, 201);
  } catch (error) {
    console.error('Share upload error:', error);
    return c.json({ error: 'Failed to upload file for sharing' }, 500);
  }
});

app.get('/shares/:id', async (c) => {
  const bucket = c.env.SHARES_BUCKET;
  const shareId = c.req.param('id');

  try {
    const object = await bucket.head(`shares/${shareId}`);

    if (!object) {
      return c.json({ error: 'Share not found' }, 404);
    }

    const expiresAt = parseInt(object.customMetadata?.expiresAt || '0');

    if (Date.now() > expiresAt) {
      await bucket.delete(`shares/${shareId}`);
      return c.json({ error: 'Share link has expired' }, 410);
    }

    return c.json({
      shareId,
      filename: object.customMetadata?.filename || 'video.webm',
      size: parseInt(object.customMetadata?.size || '0'),
      expiresAt,
      expiresIn: Math.floor((expiresAt - Date.now()) / 1000 / 60),
    });
  } catch (error) {
    console.error('Get share error:', error);
    return c.json({ error: 'Failed to get share info' }, 500);
  }
});

app.get('/shares/:id/download', async (c) => {
  const bucket = c.env.SHARES_BUCKET;
  const shareId = c.req.param('id');

  try {
    const object = await bucket.get(`shares/${shareId}`);

    if (!object) {
      return c.json({ error: 'Share not found' }, 404);
    }

    const expiresAt = parseInt(object.customMetadata?.expiresAt || '0');

    if (Date.now() > expiresAt) {
      return c.json({ error: 'Share link has expired' }, 410);
    }

    const filename = object.customMetadata?.filename || 'video.webm';

    return new Response(object.body, {
      headers: {
        'Content-Type': object.httpMetadata?.contentType || 'video/webm',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': object.size.toString(),
      },
    });
  } catch (error) {
    console.error('Download share error:', error);
    return c.json({ error: 'Failed to download share' }, 500);
  }
});

app.get('/health', (c) => {
  return c.json({ status: 'healthy', timestamp: Date.now() });
});

export default app;
