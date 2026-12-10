# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app

FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches patches
COPY apps/server/package.json apps/server/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
# Copy workspace manifests referenced by lockfile resolution (minimal set)
COPY apps/web/package.json apps/web/package.json
COPY apps/cloud/package.json apps/cloud/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/image/package.json apps/image/package.json
COPY apps/studio/package.json apps/studio/package.json
COPY packages/agent/package.json packages/agent/package.json
COPY packages/agent-runner/package.json packages/agent-runner/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/creation-agent/package.json packages/creation-agent/package.json
COPY packages/creation-bindings/package.json packages/creation-bindings/package.json
COPY packages/creation-core/package.json packages/creation-core/package.json
COPY packages/creation-schema/package.json packages/creation-schema/package.json
COPY packages/fxpkg/package.json packages/fxpkg/package.json
COPY packages/image-core/package.json packages/image-core/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @openreel/server... --filter @openreel/plugin-sdk...

FROM deps AS build
COPY packages/plugin-sdk packages/plugin-sdk
COPY apps/server apps/server
COPY plugins plugins
RUN pnpm --filter @openreel/plugin-sdk build
RUN pnpm --filter @openreel/server build

FROM node:22-bookworm-slim AS runner
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl && rm -rf /var/lib/apt/lists/*
# runtime node_modules for server
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/apps/server/node_modules /app/apps/server/node_modules
COPY --from=build /app/packages/plugin-sdk /app/packages/plugin-sdk
COPY --from=build /app/apps/server/dist /app/apps/server/dist
COPY --from=build /app/apps/server/package.json /app/apps/server/package.json
COPY --from=build /app/apps/server/comfy-workflows /app/apps/server/comfy-workflows
COPY --from=build /app/plugins /app/plugins
# non-code assets used by local-compose/bgm/fonts fallback
COPY --from=build /app/apps/server/src/render /app/apps/server/src/render
ENV PORT=4000
# The compiled entrypoint lives under dist/apps/server/src, so the source-tree
# default (<repo>/plugins) no longer resolves; point the loader at the copied dir.
ENV OPENREEL_PLUGIN_DIR=/app/plugins
EXPOSE 4000
CMD ["node", "apps/server/dist/apps/server/src/main.js"]
