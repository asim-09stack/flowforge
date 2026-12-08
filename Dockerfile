# syntax=docker/dockerfile:1

# ---------------------------------------------------------------- builder
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# pnpm declines some operations without a TTY unless it knows the run is
# unattended.
ENV CI=true

RUN corepack enable && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Manifests first, so dependency installation is cached independently of
# source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json      packages/core/
COPY packages/server/package.json    packages/server/
COPY packages/cli/package.json       packages/cli/
COPY packages/dashboard/package.json packages/dashboard/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages

RUN pnpm --filter @flowforge/core --filter @flowforge/server run build

# `deploy` produces a self-contained directory: workspace dependencies are
# injected as real directories and third-party packages are hard-linked out of
# the store, so nothing depends on pnpm's symlink layout surviving a COPY.
RUN pnpm --filter @flowforge/server --prod --legacy deploy /app/bundle

# ---------------------------------------------------------------- runtime
FROM node:20-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATABASE_URL=/app/data/flowforge.db

COPY --from=builder /app/bundle ./

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
