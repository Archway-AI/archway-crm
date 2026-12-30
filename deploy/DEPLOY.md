# Deploying Archway CRM

Archway CRM runs as a standalone Apache-2.0 self-hosted stack or inside the Archway Estate with Console OIDC, Action Ledger, Flows, and Connections.

## Option 1. Single-host self-hosted stack

Run the bootstrap script to generate strong random secrets in `deploy/.env` (mode `0600`), start Postgres 18, apply migrations `0001` through `0028` (91 `FORCE ROW LEVEL SECURITY` tables) with the least-privilege `crm_app` role, and start `crm-api`, `crm-worker`, `crm-app`, `crm-portals`, and `temporal`.

```sh
./deploy/single-host/up.sh --seed
```

Omit `--seed` to start an empty workspace. The script runs migrations inside the `crm-api` container, so the host only needs Docker and OpenSSL.

See the [database bootstrap measurements and full-stack timing procedure](../docs/database.md#database-bootstrap-timing).

New installations use sandbox mail and set `CRM_DISABLE_AUTOMATED_OUTBOUND=1` on the API and worker. Existing environment files are preserved. Recreate both services after changing the interlock. Keep automated commercial cadence enrollment and advancement disabled until the operator has reviewed eligibility and outbound policy.

The Compose defaults advertise loopback URLs. For a hosted installation, set `CRM_PUBLIC_BASE_URL` and `CRM_PORTALS_URL` to your public HTTPS origins. If pairing with Console, configure its issuer, client ID and registered resource URI. Set `ARCHWAY_CONSOLE_RESOURCE_URI` explicitly if it differs from the public API URL. Connect broker credentials are optional and scoped to the API and worker. Action Ledger credentials are optional and scoped to the API.

On a new seeded stack, run `node --env-file=deploy/.env scripts/smoke-standalone.mjs` with Node 24. It reads a demo company through the API and loads the Today page. The CI standalone job uses an isolated runner and a temporary environment file.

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

Create a Neon Postgres 18 project and run migrations `sql/0001_init.sql` through `sql/0028_helpdesk_ticket_metadata.sql` (91 tenant-isolated `FORCE RLS` tables plus `pg_trgm`, `tsvector` GIN indexes, and pure SQL `crm_cosine_similarity`) together with `sql/setup-app-role.sql` to create the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`).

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

### Verify a logical restore before opening traffic

Restore into a fresh, isolated PostgreSQL 18 cluster with the matching CRM schema version. Keep ingress, workers and schedulers stopped. Verify the backup checksum and load a trusted dump using a restricted administrative session. The single-host dump omits ownership and privileges. A successful load can leave both service roles unable to read tables and grant PUBLIC execution on privileged functions.

1. Reapply [application access](../sql/setup-app-role.sql) and [backup access](../sql/setup-backup-role.sql) on the restored database. **Both scripts set passwords on cluster-wide login roles, including existing roles.** Never run them on a cluster shared with a live instance. Use the same protected credential references as the recovered services. Have the administrator supply `crm.app_password` and `crm.backup_password` through the secure provisioning session, with any custom `crm.app_role` and `crm.backup_role` settings. Keep credentials out of shell arguments, SQL files, logs and history.
2. Open a fresh administrative connection to the isolated target. Use a protected libpq service and password file. From the checkout root, run the [read-only check](single-host/verify-restore.sql). Replace the service name and, for custom roles, set both nonsecret role names in the connection options.

   ```sh
   PGSERVICE=crm_recovery_admin \
   PGOPTIONS='-c default_transaction_read_only=on -c row_security=on -c crm.app_role=crm_app -c crm.backup_role=crm_backup' \
   psql -X -qAt -v ON_ERROR_STOP=1 -f deploy/single-host/verify-restore.sql
   ```

3. Require exit code zero and exactly `CRM_RESTORE_READY`. Any error, missing result or `CRM_RESTORE_NOT_READY` means keep traffic and workers stopped. Review the reported privilege categories and rerun the check after correcting the target. The check reads PostgreSQL catalogs for the schema through migration 0028. It cannot verify passwords, row contents or tenant policy semantics.
4. Check worker discovery before resuming senders. With a fresh app login, row security on and no active organization, compare the results of `crm_discover_active_orgs` and `crm_connections_due_orgs` against known eligible organizations. Forced row security can silently hide every organization when a restored function has the wrong owner. Each function needs a trusted owner independent of both service roles, with superuser or `BYPASSRLS` status, schema usage and read access to its source tables. Preserve the hardened search path from migration 0020. Never grant bypass to the app. Keep traffic stopped if discovery or permissions are unexpected.
5. A scheduler column failure requires checking the type and name of `crm_cadence_runs.scheduler_polled_at` and following the upgrade instructions below for earlier approval-only candidates. Verify actual app and backup logins, compare records to a trusted snapshot and test tenant isolation. Reconcile uncertain dispatch claims against external acknowledgements before resuming senders.

For an offline regression test with PostgreSQL 18 tools on PATH, run `bash scripts/test-restore-check.sh` as an unprivileged user. It creates its own disposable socket-only cluster and uses no configured database.

## Pipeline snapshot upgrades and recovery

Pause snapshot saves, reports and exports during the upgrade. Apply migration
[`0027_snapshot_recapture.sql`](../sql/0027_snapshot_recapture.sql) before starting
the updated API. Run the restore check above on a restored database. Update every
API instance together. Older readers include superseded deals and older writers
cannot restore them to a snapshot. Keep reporting paused on rollback until all
instances understand the same schema.

A save replaces the set of active deals for that organization and date, even
when the set is empty. Previous dates stay intact. The migration leaves existing
snapshots unchanged. If a historical save was inaccurate, reconcile it with
contemporaneous records. Saving today’s figures under an earlier date would
rewrite that date with current values.

## Cadence dispatch upgrades and recovery

Stop scheduled workers and prevent manual advancement on every API instance before upgrading. Drain outstanding sends and reconcile any uncertain handoffs from the old version. Migration `0026_cadence_dispatch_claims.sql` cannot infer earlier deliveries. Apply it, rerun `sql/setup-app-role.sql` and refresh `sql/setup-backup-role.sql` for logical backups, including custom roles. Upgrade every sender before resuming. Older versions ignore claims. Keep outbound work stopped during a rollback or point-in-time restore until you have accounted for sends outside the restored snapshot.

Apply [migration 0028](../sql/0028_helpdesk_ticket_metadata.sql) before deploying the ticket-aware API or worker. Verify that `crm_activities.helpdesk_ticket_json` exists and has type `jsonb`. Keep manual and scheduled sends paused until all Helpdesk writers and cadence senders use this version. Old writers only store a summary. See [legacy ticket holds](../docs/database.md) for the 30-day expiry rule.

Each sender commits a claim for an organization, run and step before dispatch. Manual and scheduled attempts share this key. No database lock is held while sending. A late opt-out can stop the next step, but it cannot recall an in-flight message. Acknowledgement means the chosen transport returned an identifier. It does not prove recipient delivery. Sandbox and shadow identifiers are local test evidence.

Each tenant tick selects up to 20 ordinary steps and 20 approval checks independently, excluding claims. The current step's approval flag only selects a queue. The worker evaluates stop conditions and enforces approval before handoff. A scheduled approval check cannot send, even if another caller moved the run to a later step. Waiting creates no claim. A final handoff that races a stop reports `sent` and retains the stop. Only a successful final progress update reports `completed`.

If a queue has more than 20 candidates, one extra statement rotates stalled work from that queue. Missing email addresses, archived recipients and approval waits cannot keep a later ready run out of every batch. Stop checks precede the email requirement. The worker records `scheduler_polled_at` only for active, due, unchanged steps without claims. It orders work by the later of the poll time and business due time, then by run ID. Review eligibility, due dates and business modification times remain unchanged.

For an earlier private candidate, check the entry for `0026_cadence_dispatch_claims.sql` in `public.crm_schema_migrations` before upgrading. If the migration is pending, the normal runner preserves existing `approval_polled_at` values by renaming the column to `scheduler_polled_at`. If the recorded checksum matches, the runner skips the file.

If the recorded checksum differs, keep senders paused. The runner stops on a mismatch. Replaying the SQL by hand leaves the mismatch in place. Preserve the recorded migration and ledger, and have the maintainer reconcile the candidate's schema and migration history on a restored copy before upgrading.

Each queue may scan due tenant rows and sort candidates. At most 42 rows return, including one overflow indicator per queue. Each tick attempts up to 40 steps and the rotation statement updates at most 40 rows. A stable queue of N due steps normally takes up to ceil(N / 20) successful ticks to revisit every candidate. This ordering adds no retry delay. A persistently invalid recipient can generate a warning every tick until corrected or paused. Overlapping workers, churn and failed rotation writes can slow progress.

Alert on `CRM cadence advancement failed` and monitor outstanding claims, including those left by crashes. Run this query in the affected tenant's transaction. A recent result can still be in flight.

```sql
SELECT c.run_id, c.step_index, c.transport, c.claimed_at, c.acknowledged_at, r.status
FROM public.crm_cadence_dispatch_claims c
JOIN public.crm_cadence_runs r ON r.org_id = c.org_id AND r.id = c.run_id
WHERE c.receipt_id IS NULL OR r.current_step = c.step_index
ORDER BY c.claimed_at;
```

- **Missing receipt** means the worker may have stopped before handoff, lost the response or failed to save it. The claim has no expiry. An empty provider search is insufficient evidence to resend.
- **Acknowledged current step** can indicate a failure writing mailbox history or advancing the run, or a pause or stop during handoff. Compare the stored receipt and mailbox history with provider evidence. Preserve any newer stop or pause. Repair confirmed history and progress under change control without resending.
- **Uncertain outcome** stays blocked on both scheduled and manual paths. Never clear a claim or re-enroll to force a retry. Before considering any new attempt, require authoritative proof of non-acceptance, ensure the old sender cannot resume, and recheck eligibility and approvals. No automatic recovery or operator retry is provided.

Claims follow the run's lifetime. Back up claims together with runs and mailbox history. The key covers one step of one run. It cannot deduplicate separate enrollments or prevent a provider from duplicating an accepted message.

## Optional Connections event delivery

Run migration `0025_connections_outbox.sql` and the role setup before upgrading the API. The owner of `crm_connections_due_orgs` needs the same cross-organization discovery capability as `crm_discover_active_orgs`. Keep the API on the unprivileged application role. Verify recovery with the live PostgreSQL test in `apps/api/test/connections-outbox-live-pg.test.mjs`.

For a paired deployment set `ARCHWAY_CONNECTIONS_URL` and `ARCHWAY_CONNECTIONS_WEBHOOK_SECRET` in the API environment. Leave both unset for standalone use. Shadow mode skips the live queue and leaves existing retries paused. Drain before changing the URL. Pending rows are bound to the original URL digest and will resume only with the original URL configured.

The API persists the event before the first HTTP attempt. This is separate from the originating business transaction. If a write reports a delivery error, check the record before repeating it. The receiver must deduplicate by `event_id`, also sent as `Idempotency-Key`. Network failures, HTTP 408, 429 and 5xx responses retry up to six total attempts. The API checks every five seconds. A crashed attempt becomes eligible after sixty seconds. Subscribers and playbooks do not run again on a transport retry.

Inspect status using an organization-scoped database session with `app.org_id` set. Alert on dead letters and overdue attempts. The API logs event IDs, attempt numbers and status without payloads. A successful POST clears the stored payload. Dead letters retain the payload for review. The live queue retires terminal rows older than seven days in batches. Retention pauses when live delivery is disabled.

```sql
SELECT event_id, status, attempts, http_status, next_attempt_at, updated_at
FROM public.crm_connections_outbox
WHERE status = 'dead_letter' OR next_attempt_at < now() - interval '1 minute'
ORDER BY updated_at LIMIT 100;
```
