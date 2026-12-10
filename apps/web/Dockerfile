# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches patches
COPY apps/web/package.json apps/web/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/cloud/package.json apps/cloud/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/image/package.json apps/image/package.json
COPY apps/studio/package.json apps/studio/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY packages/agent/package.json packages/agent/package.json
COPY packages/agent-runner/package.json packages/agent-runner/package.json
COPY packages/creation-agent/package.json packages/creation-agent/package.json
COPY packages/creation-bindings/package.json packages/creation-bindings/package.json
COPY packages/creation-core/package.json packages/creation-core/package.json
COPY packages/creation-schema/package.json packages/creation-schema/package.json
COPY packages/fxpkg/package.json packages/fxpkg/package.json
COPY packages/image-core/package.json packages/image-core/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @openreel/web...

COPY apps/web apps/web
COPY packages packages
COPY tsconfig.base.json ./

ARG VITE_OPENREEL_SERVER_URL=/api
ENV VITE_OPENREEL_SERVER_URL=$VITE_OPENREEL_SERVER_URL
# WASM artifacts are gitignored (packages/core/src/wasm/*/build), so a clean
# checkout must build them before Vite resolves the import.meta.url assets.
RUN pnpm --filter @openreel/core build:wasm
# web package build script runs tsc --noEmit && vite build; allow docker build to produce dist via vite directly
RUN pnpm --filter @openreel/web exec vite build

FROM nginx:1.27-alpine AS runner
COPY apps/web/docker-nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
