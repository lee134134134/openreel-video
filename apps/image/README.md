# OpenReel Image (frozen)

**Status: frozen independent image editor (Phase 4 / decision D-2 A).** `apps/image` remains a standalone product (`@openreel/image` + `@openreel/image-core`); it is not merged into `apps/web`, and `apps/web` intentionally exposes no image-editing entry. New features are frozen; maintenance fixes only.

## Boundary

- **In scope**: standalone browser image editor deployed separately (Cloudflare Pages `wrangler` target).
- **Out of scope**: embedding image editing in the Web video editor (`apps/web`) or Desktop renderer.
- Shared primitives live in `packages/image-core` and `packages/ui`.

## Development

```bash
pnpm -C apps/image dev
pnpm -C apps/image typecheck
pnpm -C apps/image test:run
pnpm -C apps/image build
pnpm -C apps/image deploy
```

Do not add a Web image-editing route/entry without revisiting decision D-2.
