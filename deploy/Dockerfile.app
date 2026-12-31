# syntax=docker/dockerfile:1.7
# Archway CRM Calm 4-Screen Workspace (Next.js 16 + React 19).
# Build from repository root:
#   docker build -f deploy/Dockerfile.app -t archway/crm-app:local .

ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS builder
WORKDIR /app
ENV CI=true
RUN corepack enable && corepack prepare pnpm@10 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY apps/app/package.json ./apps/app/
RUN --mount=type=cache,id=archway-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm/store --filter @archwayai/crm-app...
COPY packages/contracts/ ./packages/contracts/
COPY apps/app/ ./apps/app/
RUN pnpm --filter @archwayai/crm-contracts build && pnpm --filter @archwayai/crm-app build \
    && rm -rf apps/app/.next/cache apps/app/test packages/contracts/test

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="archway-crm-app" \
      org.opencontainers.image.description="Archway CRM Calm 4-Screen Workspace" \
      org.opencontainers.image.source="https://github.com/Archway-AI/archway-crm" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3020
COPY --chown=node:node LICENSE NOTICE ./
COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/contracts ./packages/contracts
COPY --from=builder --chown=node:node /app/apps/app ./apps/app
USER node
WORKDIR /app/apps/app
EXPOSE 3020
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "const p=process.env.PORT||'3020';fetch('http://127.0.0.1:'+p+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["sh", "-c", "exec ./node_modules/.bin/next start -H 0.0.0.0 -p ${PORT:-3020}"]
