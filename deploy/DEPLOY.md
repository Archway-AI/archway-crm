# Deploying Archway CRM

Archway CRM runs equally well as a **standalone open-source self-hosted stack** or **mounted inside the Archway Estate** (Console OIDC + Action Ledger + Flows + Connections).

## Option 1: Single-Host Self-Hosted Stack (`< 5 min`)

1. Generate strong secrets and create `.env`:
   ```sh
   POSTGRES_ADMIN_PASSWORD=$(openssl rand -hex 24)
   CRM_APP_PASSWORD=$(openssl rand -hex 24)
   ARCHWAY_CRM_TOKEN=$(openssl rand -hex 24)
   CRM_REPLY_SIGNING_SECRET=$(openssl rand -hex 24)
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

## Option 2: Multi-Tenant Cloud (Archway Estate Standard)

- **Database:** Neon Postgres 18 with `sql/0001_init.sql`..`0003_phase3_cadences.sql` + `sql/setup-app-role.sql` (`crm_app`, `NOSUPERUSER NOBYPASSRLS`) and `sql/setup-backup-role.sql` (`crm_backup` read-only).
- **Control Plane API & Temporal Workers:** DigitalOcean App Platform / Kubernetes (`deploy/Dockerfile.api`).
- **Calm 4-Screen UI (`apps/app`):** Vercel (Next.js 16) with `ARCHWAY_CONSOLE_URL` + PKCE credentials for Console chrome, or standalone mode without Console.
- **Public Buyer Portals (`apps/portals`):** Cloudflare Workers (`apps/portals/wrangler.jsonc`) or standalone container (`deploy/Dockerfile.portals`).
- **Backups:** Run `deploy/single-host/backup.sh` via systemd timer or cron using `crm_backup`.
