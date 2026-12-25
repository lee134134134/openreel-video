# OpenReel Studio (frozen)

**Status: frozen (Phase 4 / decision D-1 A).** The canonical motion / effect authoring surface is now **Web `#/motion`** (`apps/web`, `MOTION_CREATOR_ENABLED = true`). This app is kept frozen for reference and should not receive new features; bug fixes are limited to keeping the existing Playwright e2e suite runnable.

The workspace tree is intentionally retained because repository verification scripts depend on its Playwright installation:

- `scripts/verify-ai-workspace.cjs`
- `scripts/verify-ai-media-edits.cjs`
- root `pnpm test:e2e` (`pnpm --filter @openreel/studio test:e2e`)

## Development

```bash
pnpm -C apps/studio dev
pnpm -C apps/studio typecheck
pnpm -C apps/studio test:run
pnpm -C apps/studio test:e2e
pnpm -C apps/studio build
```

Do not add new product entry points here; use `apps/web` Motion Creator instead.
