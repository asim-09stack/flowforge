# syntax=docker/dockerfile:1

# ---------------------------------------------------------------- builder
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# pnpm refuses to remove a modules directory without a TTY unless it knows it
# is running unattended, which `pnpm prune` below needs.
ENV CI=true

RUN corepack enable && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Copy manifests first so dependency installation is cached independently
# of source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json      packages/core/
COPY packages/server/package.json    packages/server/
COPY packages/cli/package.json       packages/cli/
COPY packages/dashboard/package.json packages/dashboard/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages

RUN pnpm --filter @flowforge/core --filter @flowforge/server --filter @flowforge/cli run build \
    && pnpm --filter @flowforge/dashboard run build

# Reinstall without dev dependencies for the runtime layer.
RUN pnpm prune --prod

# ---------------------------------------------------------------- runtime
FROM node:20-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATABASE_URL=/app/data/flowforge.db

COPY --from=builder /app/node_modules          ./node_modules
COPY --from=builder /app/package.json          ./package.json
COPY --from=builder /app/packages/core/dist    ./packages/core/dist
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder /app/packages/server/dist  ./packages/server/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "packages/server/dist/main.js"]
