# Deploying Archway CRM

Archway CRM runs as a standalone Apache-2.0 self-hosted stack or inside the Archway Estate with Console OIDC, Action Ledger, Flows, and Connections.

## Option 1. Single-host self-hosted stack

Run the bootstrap script to generate strong random secrets in `deploy/.env` (mode `0600`), start Postgres 18, apply migrations `0001` through `0024` (89 `FORCE ROW LEVEL SECURITY` tables) with the least-privilege `crm_app` role, and start `crm-api`, `crm-worker`, `crm-app`, `crm-portals`, and `temporal`.

```sh
./deploy/single-host/up.sh --seed
```

Omit `--seed` to start an empty workspace. The script runs migrations inside the `crm-api` container, so the host only needs Docker and OpenSSL.

See the [database bootstrap measurements and full-stack timing procedure](../docs/database.md#database-bootstrap-timing).

Local endpoints after boot

- Operator workspace at `http://127.0.0.1:3020/today`
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs` (aliased at `/docs`)
- Machine-readable OpenAPI 3.1 JSON at `http://127.0.0.1:4201/v1/openapi.json`
- Control plane health at `http://127.0.0.1:4201/healthz`
- Public buyer portals at `http://127.0.0.1:4321/`
- Temporal UI at `http://127.0.0.1:8233/`

### Manual Docker Compose steps

If you manage `.env` externally, set `POSTGRES_ADMIN_PASSWORD`, `CRM_APP_PASSWORD`, `ARCHWAY_CRM_TOKEN`, `CRM_REPLY_SIGNING_SECRET`, and `CRM_PORTAL_SIGNING_SECRET`, then run the following commands.

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml run --rm --no-deps crm-api \
  node packages/cli/dist/index.js migrate \
  --database-url "postgres://crm_admin:${POSTGRES_ADMIN_PASSWORD}@postgres:5432/archway_crm" \
  --app-password "${CRM_APP_PASSWORD}"
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d --build
```

Optional AI gateway variables in `deploy/.env` include `CRM_AI_PROVIDER`, `CRM_AI_GEMINI_MODEL`, `GEMINI_API_KEY`, `NEON_AI_GATEWAY_BASE_URL`, and `NEON_AI_GATEWAY_TOKEN`. Without an AI key, agents fall back to the deterministic engine.

## Option 2. Multi-tenant cloud (Vercel, Neon, and DigitalOcean)

### 1. Database on Neon Postgres 18

Create a Neon Postgres 18 project and run migrations `sql/0001_init.sql` through `sql/0024_rls_org_helper.sql` (89 tenant-isolated `FORCE RLS` tables plus `pg_trgm`, `tsvector` GIN indexes, and pure SQL `crm_cosine_similarity`) together with `sql/setup-app-role.sql` to create the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`).

```sh
CRM_APP_PASSWORD=$(openssl rand -hex 24)
node packages/cli/dist/index.js migrate \
  --database-url "$NEON_ADMIN_DATABASE_URL" \
  --app-password "$CRM_APP_PASSWORD"
```

Set `DATABASE_URL` in production to `postgres://crm_app:${CRM_APP_PASSWORD}@<neon-host>/archway_crm?sslmode=require`. Both `crm-api` and `crm-worker` refuse to boot under a superuser or `BYPASSRLS` role.

### 2. Control plane API, portals, and durable worker on DigitalOcean

Deploy [deploy/do-app.yaml](./do-app.yaml), which defines `crm-api` (Hono + Rust/WASM kernel), `crm-portals` (Astro 5), `crm-worker` (`deploy/Dockerfile.worker`), and the `PRE_DEPLOY` `crm-migrate` job.

```sh
doctl apps create --spec deploy/do-app.yaml
```

Set encrypted secrets in DigitalOcean App Platform (`DATABASE_URL`, `ADMIN_DATABASE_URL`, `ARCHWAY_CRM_TOKEN`, `CRM_REPLY_SIGNING_SECRET`, `CRM_PORTAL_SIGNING_SECRET`, `ARCHWAY_CRM_REPLY_SECRET`, `RESEND_API_KEY`, `ARCHWAY_ACTION_LEDGER_API_KEY`, and optionally `GEMINI_API_KEY` or `CRM_COMMERCE_WEBHOOK_SECRET`), then attach custom domains.

- `api.crm.archwayai.com` routes `/v1` (including `/v1/docs`, `/v1/openapi.json`, `/v1/llms-full.txt`, and `/v1/mcp`), `/.well-known/agent-card.json`, `/llms.txt`, `/llms-full.txt`, `/docs`, `/healthz`, and `/readyz` to `crm-api`.
- `portals.crm.archwayai.com` routes `/` to `crm-portals` (or deploy `apps/portals` to Cloudflare Workers with `apps/portals/wrangler.jsonc`).

### 3. Operator workspace on Vercel

Import `Archway-AI/archway-crm` in Vercel with Root Directory set to `apps/app`. Vercel reads [apps/app/vercel.json](../apps/app/vercel.json) and builds without a Rust toolchain.

Required Vercel environment variables

- `CRM_API_URL=https://api.crm.archwayai.com`
- `ARCHWAY_CRM_TOKEN=<standalone fallback token>`
- `ARCHWAY_CONSOLE_URL=https://console.archwayai.com`
- `ARCHWAY_CONSOLE_CLIENT_ID=<console OIDC client ID>`
- `ARCHWAY_CONSOLE_REDIRECT_URI=https://crm.archwayai.com/api/auth/callback`
- `ARCHWAY_CONSOLE_COOKIE_KEYS=<openssl rand -base64 32>`

### 4. Archway Console launcher registration

Add the CRM entry to `archway-console` `OAUTH_APP_RESOURCES` so the launcher tile opens the live workspace and mints JWKS-verified tokens for `crm-api`.

```json
{
  "appSlug": "crm",
  "resourceUri": "https://api.crm.archwayai.com",
  "launchUrl": "https://crm.archwayai.com/today",
  "shared": true
}
```

### 5. Backups

Run [deploy/single-host/backup.sh](./single-host/backup.sh) via systemd timer or cron using the read-only `crm_backup` role (`sql/setup-backup-role.sql`), or enable Neon Point-in-Time Recovery (PITR).
