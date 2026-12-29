FROM --platform=$BUILDPLATFORM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS workspace

WORKDIR /app

COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps/computer/package.json apps/computer/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/landing/package.json apps/landing/package.json
COPY apps/ios/package.json apps/ios/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/client-core/package.json packages/client-core/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/shell-jobs/package.json packages/shell-jobs/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/design-tokens/package.json packages/design-tokens/package.json
COPY packages/live/package.json packages/live/package.json
COPY packages/messaging/package.json packages/messaging/package.json
COPY packages/product-core/package.json packages/product-core/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY patches ./patches
COPY vendor/sheetjs/xlsx-0.20.3.tgz vendor/sheetjs/xlsx-0.20.3.tgz

FROM workspace AS build
RUN bun install --frozen-lockfile --production --filter @openteam/server --filter @openteam/worker --filter @openteam/db
COPY apps/server ./apps/server
COPY apps/worker ./apps/worker
COPY packages/contracts ./packages/contracts
COPY packages/plugin-sdk ./packages/plugin-sdk
COPY packages/plugins ./packages/plugins
COPY packages/db ./packages/db
COPY packages/live ./packages/live
COPY packages/messaging ./packages/messaging
COPY packages/product-core ./packages/product-core
RUN bun --filter @openteam/db db:generate
RUN bun --filter @openteam/server build && bun --filter @openteam/worker build

# The schema sync only needs packages/db and its dependencies (Prisma CLI, its schema
# engine, and pg), so it gets its own slim stage instead of inheriting the full build stage.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS migrate-build
WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps/computer/package.json apps/computer/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/landing/package.json apps/landing/package.json
COPY apps/ios/package.json apps/ios/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/client-core/package.json packages/client-core/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/shell-jobs/package.json packages/shell-jobs/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/design-tokens/package.json packages/design-tokens/package.json
COPY packages/live/package.json packages/live/package.json
COPY packages/messaging/package.json packages/messaging/package.json
COPY packages/product-core/package.json packages/product-core/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY patches ./patches
COPY vendor/sheetjs/xlsx-0.20.3.tgz vendor/sheetjs/xlsx-0.20.3.tgz
ENV PRISMA_CLI_BINARY_TARGETS=debian-openssl-3.0.x,linux-arm64-openssl-3.0.x
RUN bun install --frozen-lockfile --production --filter @openteam/db \
  && rm -rf /root/.bun/install/cache
COPY packages/db/prisma.config.ts packages/db/prisma.config.ts
COPY packages/db/prisma packages/db/prisma
COPY packages/db/scripts packages/db/scripts
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS migrate
WORKDIR /app
COPY --from=migrate-build /app /app
ENV NODE_ENV=production
ENV HOME=/tmp
ENV XDG_CACHE_HOME=/tmp/.cache
ENV CHECKPOINT_DISABLE=1
USER 1000:1000
CMD ["bun", "--filter", "@openteam/db", "db:deploy"]

# Ship the native preview codec for the runtime architecture alongside the server bundle.
FROM workspace AS image-preview-deps
ARG TARGETARCH
RUN cpu="$TARGETARCH"; if [ "$cpu" = amd64 ]; then cpu=x64; fi; \
    bun install --frozen-lockfile --production --filter @openteam/server --cpu="$cpu" --os=linux --libc=glibc \
    && sharp_dir="$(realpath apps/server/node_modules/sharp)" \
    && mkdir -p /preview/node_modules \
    && cp -LR "$(dirname "$sharp_dir")/." /preview/node_modules/

FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS server
WORKDIR /app
# The bundle reads plugin package files beside it on install, instead of holding them in memory.
COPY --from=build /app/apps/server/dist/ ./
COPY --from=image-preview-deps /preview/node_modules ./node_modules
ENV NODE_ENV=production
ENV HOME=/tmp
ENV XDG_CACHE_HOME=/tmp/.cache
USER 1000:1000
EXPOSE 8787
CMD ["bun", "main.js"]

FROM node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS worker
WORKDIR /app
COPY --from=build /app/apps/worker/dist/main.js ./main.js
COPY --from=build /app/apps/worker/dist/healthcheck.js ./healthcheck.js
ENV NODE_ENV=production
USER 1000:1000
# Prisma's query compiler is wasm. V8's optimizing tier allocates 110-140 MB compiling it on the
# first queries, which glibc keeps after V8 frees it; the baseline tier runs it as fast here.
CMD ["node", "--liftoff-only", "main.js"]
