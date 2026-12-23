# Deploying Archway CRM

Archway CRM runs equally well as a **standalone open-source self-hosted stack** or **mounted inside the Archway Estate** (Console OIDC + Action Ledger + Flows + Connections).

## Option 1: Single-Host Self-Hosted Stack (`< 5 min`)

1. Generate strong secrets and create `.env`:
   ```sh
   POSTGRES_ADMIN_PASSWORD=$(openssl rand -hex 24)
   CRM_APP_PASSWORD=$(openssl rand -hex 24)
   ARCHWAY_CRM_TOKEN=$(openssl rand -hex 24)
   CRM_REPLY_SIGNING_SECRET=$(openssl rand -hex 24)
   CRM_PORTAL_SIGNING_SECRET=$(openssl rand -hex 24)
   ```
2. Start Postgres 18 first and run fail-closed migrations + least-privilege `crm_app` role bootstrap:
   ```sh
   docker compose -f deploy/docker-compose.prod.yml up -d postgres
   node packages/cli/dist/index.js migrate \
     --database-url "postgres://crm_admin:${POSTGRES_ADMIN_PASSWORD}@127.0.0.1:5432/archway_crm" \
     --app-password "${CRM_APP_PASSWORD}"
   ```
3. Seed the B2B Wholesale demo workspace (optional):
   ```sh
   node packages/cli/dist/index.js seed \
     --database-url "postgres://crm_app:${CRM_APP_PASSWORD}@127.0.0.1:5432/archway_crm" \
     --org org_demo
   ```
4. Boot the full stack (`crm-api`, `crm-app`, `crm-portals`, `temporal`):
   ```sh
   docker compose -f deploy/docker-compose.prod.yml up -d --build
   ```
   - Calm 4-Screen Workspace: `http://127.0.0.1:3020/today`
   - Control Plane API & MCP: `http://127.0.0.1:4201/healthz`
   - Public Buyer Portals: `http://127.0.0.1:4321/`

## Option 2: Multi-Tenant Cloud (Vercel + Neon + DigitalOcean App Platform)

### 1. Database — Neon Postgres 18 (`FORCE ROW LEVEL SECURITY`)
Create a Neon Postgres 18 project and run the fail-closed migration & role bootstrap using your admin connection string (all 5 migrations `sql/0001_init.sql`..`sql/0005_agent_proposals_and_search.sql` — 34 tenant-isolated tables + `pg_trgm` / `tsvector` GIN indexes + `sql/setup-app-role.sql` creating least-privilege `crm_app` with `NOSUPERUSER NOBYPASSRLS`):

```sh
CRM_APP_PASSWORD=$(openssl rand -hex 24)
node packages/cli/dist/index.js migrate \
  --database-url "$NEON_ADMIN_DATABASE_URL" \
  --app-password "$CRM_APP_PASSWORD"
```

Use the **`crm_app`** connection string (`postgres://crm_app:${CRM_APP_PASSWORD}@<neon-host>/archway_crm?sslmode=require`) for `DATABASE_URL` in production — `crm-api` refuses to boot if given a superuser or `BYPASSRLS` role.

### 2. Control Plane API & Public Buyer Portals — DigitalOcean App Platform
Deploy [`deploy/do-app.yaml`](./do-app.yaml) (includes `crm-api` with Rust/WASM kernel + `crm-portals` + `PRE_DEPLOY` migration job):

```sh
doctl apps create --spec deploy/do-app.yaml
```

Set the encrypted secrets in DigitalOcean App Platform (`DATABASE_URL`, `ADMIN_DATABASE_URL`, `ARCHWAY_CRM_TOKEN`, `CRM_REPLY_SIGNING_SECRET`, `CRM_PORTAL_SIGNING_SECRET`, `RESEND_API_KEY`, `ARCHWAY_ACTION_LEDGER_API_KEY`) and attach custom domains:
- `api.crm.archwayai.com` → `crm-api`
- `portals.crm.archwayai.com` → `crm-portals` (or deploy `apps/portals` to Cloudflare Workers via `apps/portals/wrangler.jsonc`)

### 3. Calm 4-Screen Workspace (`apps/app`) — Vercel
Import `Archway-AI/archway-crm` in Vercel and set **Root Directory** to `apps/app`. Vercel automatically reads [`apps/app/vercel.json`](../apps/app/vercel.json) (no Rust toolchain required).

Configure Vercel Environment Variables:
- `CRM_API_URL=https://api.crm.archwayai.com`
- `ARCHWAY_CRM_TOKEN=<same token for standalone fallback>`
- `ARCHWAY_CONSOLE_URL=https://console.archwayai.com`
- `ARCHWAY_CONSOLE_CLIENT_ID=<console OIDC client ID>`
- `ARCHWAY_CONSOLE_REDIRECT_URI=https://crm.archwayai.com/api/auth/callback`
- `ARCHWAY_CONSOLE_COOKIE_KEYS=<openssl rand -hex 32>`

### 4. Wire the Archway Console Launcher Tile
Add the CRM resource entry to `archway-console`'s `OAUTH_APP_RESOURCES` configuration so the `CRM` tile in the Console App Launcher points to your live Vercel URL and mints JWKS-verified tokens for `crm-api`:

```json
{
  "appSlug": "crm",
  "resourceUri": "https://api.crm.archwayai.com",
  "launchUrl": "https://crm.archwayai.com/today",
  "shared": true
}
```

### 5. Backups
Run `deploy/single-host/backup.sh` via systemd timer or cron using the read-only `crm_backup` role (`sql/setup-backup-role.sql`), or enable Neon Point-in-Time Recovery (PITR).
