# Deploying Archway CRM

Archway CRM runs as a standalone Apache-2.0 self-hosted stack or inside the Archway Estate with Console OIDC, Action Ledger, Flows, and Connections.

## Option 1. Single-host self-hosted stack

### Initial installation (empty workspace vs demo workspace)

Run the bootstrap script to generate strong random secrets in `deploy/.env` (mode `0600`), including `ARCHWAY_CRM_SESSION_SECRET` with `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0`. It starts Postgres 18, runs migrations `0001` through `0043` (112 `FORCE ROW LEVEL SECURITY` tables) as `crm_admin` to provision least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), and starts `crm-api`, `crm-worker`, `crm-app`, and `crm-portals`.

```sh
# Empty production workspace (active 6-stage sales pipeline, zero demo records)
./deploy/single-host/up.sh

# Optional local demo workspace (seeds b2b-core SaaS sample records)
./deploy/single-host/up.sh --seed
```

The script runs migrations inside the `crm-api` container, so the host only needs Docker and OpenSSL. Pass `--profile temporal` to Docker Compose to start the optional local Temporal dev server.

Initial installation gives you a local loopback stack with sandbox mail and `CRM_DISABLE_AUTOMATED_OUTBOUND=1`. Treat production HTTPS origins, third-party mail and OAuth providers, Slack integration, backups, and logical restore verification below as separate production configuration steps before migrating real customer records.

See the [database bootstrap measurements and full-stack timing procedure](../docs/database.md#database-bootstrap-timing).

New installations use sandbox mail and set `CRM_DISABLE_AUTOMATED_OUTBOUND=1` on the API and worker. Existing environment files are preserved. Recreate both services after changing the interlock. Keep automated commercial cadence enrollment and advancement disabled until the operator has reviewed eligibility and outbound policy.

The Compose defaults advertise loopback URLs. For a hosted installation, set `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` to your public HTTPS origins (the API fails fast at startup if any hosted buyer, approval, Slack, unsubscribe, or OAuth link resolves to loopback unless `CRM_ALLOW_LOOPBACK_PUBLIC_URLS=1` is explicitly set). If pairing with Console, configure its issuer, client ID and registered resource URI. Set `ARCHWAY_CONSOLE_RESOURCE_URI` explicitly if it differs from the public API URL. Connect broker credentials are optional and scoped to the API and worker. Action Ledger credentials are optional and scoped to the API.

On a seeded stack (`./deploy/single-host/up.sh --seed`), run `node --env-file=deploy/.env scripts/smoke-standalone.mjs` with Node 24. The smoke check requires the seeded `b2b-core` workspace (`Acme Cloud Systems`) and verifies fail-closed auth, the API, pipeline board, local warrants, CSV export, and Today/Governance SSR. The CI standalone job uses an isolated runner and a temporary environment file.

Local endpoints after boot

- Operator workspace at `http://127.0.0.1:3020/today`
- First-run admin setup and sign-in at `http://127.0.0.1:3020/sign-in`
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs` (aliased at `/docs`)
- Machine-readable OpenAPI 3.1 JSON at `http://127.0.0.1:4201/v1/openapi.json`
- Control plane health at `http://127.0.0.1:4201/healthz`
- Public buyer portals at `http://127.0.0.1:4321/`
- Temporal UI at `http://127.0.0.1:8234/` (optional, when started with `--profile temporal`; override via `TEMPORAL_UI_PORT`)

### Standalone authentication and local approval warrants

Standalone deployments authenticate browser operators without Archway Console. Keep `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0` and set a 32-byte `ARCHWAY_CRM_SESSION_SECRET` (`deploy/single-host/up.sh` generates one automatically). On first visit to `/sign-in` or `/today`, create the initial local admin account; passwords are stored as scrypt hashes in `crm_local_users`, sessions use AES-256-GCM encrypted `HttpOnly` cookies, and SCIM deactivation blocks further sign-ins and active tokens.

When `ARCHWAY_ACTION_LEDGER_URL` is unset, `crm-api` uses `PostgresLocalActionLedger` backed by `crm_local_warrants`. High-risk operations (`closed_won` stage moves, quote sends, and destructive pipeline changes) fail closed until an org admin approves the pending warrant through `/v1/warrants/{actionId}/approve`. Warrants are HMAC-SHA256 signed, single-use, and bound to the target record and input digest.

### Manual Docker Compose steps

If you manage `.env` externally, set `POSTGRES_ADMIN_PASSWORD`, `CRM_APP_PASSWORD`, `ARCHWAY_CRM_TOKEN`, `ARCHWAY_CRM_SESSION_SECRET`, `CRM_REPLY_SIGNING_SECRET`, `CRM_PORTAL_SIGNING_SECRET`, and `CRM_VAULT_MASTER_KEY`, then run the following commands.

```sh
set -a && . ./deploy/.env && set +a
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d --wait postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml build crm-api
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml run --rm --no-deps \
  -e ADMIN_DATABASE_URL="postgres://crm_admin:${POSTGRES_ADMIN_PASSWORD}@postgres:5432/archway_crm" \
  -e CRM_APP_PASSWORD="${CRM_APP_PASSWORD}" \
  crm-api \
  sh -c 'node packages/cli/dist/index.js migrate --database-url "$ADMIN_DATABASE_URL" --app-password "$CRM_APP_PASSWORD"'
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d --build --wait
```

To stop the stack, run `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down`.

Optional AI gateway variables in `deploy/.env` include `CRM_AI_PROVIDER`, `CRM_AI_GEMINI_MODEL`, `GEMINI_API_KEY`, `NEON_AI_GATEWAY_BASE_URL`, and `NEON_AI_GATEWAY_TOKEN`. Without an AI key, agents fall back to the deterministic engine.

### Gmail and Microsoft 365 OAuth setup

`deploy/docker-compose.prod.yml` forwards `CRM_VAULT_MASTER_KEY`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_CLIENT_ID`, and `MICROSOFT_OAUTH_CLIENT_SECRET` to both `crm-api` and `crm-worker`. Follow [docs/MAILBOX-OAUTH-SETUP.md](../docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console and Microsoft Entra ID app registration, exact scopes, redirect URIs, hosted URL preflight checks, and mailbox verification.

### Standalone Slack notifications and interactive approvals

`deploy/docker-compose.prod.yml` forwards `CRM_SLACK_BOT_TOKEN`, `CRM_SLACK_SIGNING_SECRET`, and `CRM_SLACK_WEBHOOK_URL` to both `crm-api` and `crm-worker`. In production (`NODE_ENV=production`), `POST /v1/public/slack/interactions/:orgId` fails closed with `503 SLACK_SIGNING_SECRET_NOT_CONFIGURED` until `CRM_SLACK_SIGNING_SECRET` or an org `signing_secret_ref` (`env:CRM_SLACK_*`) is set. Follow [docs/SLACK-SETUP.md](../docs/SLACK-SETUP.md) for the complete Slack App setup, `$secretRef` workspace configuration, and live workspace verification steps.

## Option 2. Multi-tenant cloud (Vercel, Neon, and DigitalOcean)

### 1. Database on Neon Postgres 18

Create a Neon Postgres 18 project and run migrations `sql/0001_init.sql` through `sql/0043_migration_v2_source_identity_and_task_fields.sql` (112 tenant-isolated `FORCE RLS` tables plus `pg_trgm`, `btree_gist`, `tsvector` GIN indexes, pure SQL `crm_cosine_similarity`, and hardened `crm_hybrid_search_candidate_ids`) together with `sql/setup-app-role.sql` to create the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`).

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

Set encrypted secrets in DigitalOcean App Platform (`DATABASE_URL`, `ADMIN_DATABASE_URL`, `CRM_APP_PASSWORD`, `ARCHWAY_CRM_TOKEN`, `CRM_REPLY_SIGNING_SECRET`, `CRM_PORTAL_SIGNING_SECRET`, `CRM_VAULT_MASTER_KEY`, `ARCHWAY_CRM_REPLY_SECRET`, `RESEND_API_KEY`, `ARCHWAY_ACTION_LEDGER_API_KEY`, and optionally `GEMINI_API_KEY` or `CRM_COMMERCE_WEBHOOK_SECRET`), then attach custom domains.

- `api.crm.archwayai.com` routes `/v1` (including `/v1/docs`, `/v1/openapi.json`, `/v1/llms-full.txt`, and `/v1/mcp`), `/.well-known/agent-card.json`, `/llms.txt`, `/llms-full.txt`, `/docs`, `/healthz`, and `/readyz` to `crm-api`.
- `portals.crm.archwayai.com` routes `/` to `crm-portals`. `apps/portals` uses `@astrojs/node` in standalone mode and runs on Docker, DigitalOcean App Platform, or any Node 24 host. Only `workers/bcc-router` deploys to Cloudflare Workers.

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

3. Require exit code zero and exactly `CRM_RESTORE_READY`. Any error, missing result or `CRM_RESTORE_NOT_READY` means keep traffic and workers stopped. Review the reported privilege categories and rerun the check after correcting the target. The check reads PostgreSQL catalogs for the schema through migration 0043. It cannot verify passwords, row contents or tenant policy semantics.
4. Check worker discovery before resuming senders. With a fresh app login, row security on and no active organization, compare the results of `crm_discover_active_orgs`, `crm_connections_due_orgs`, and `crm_buyer_effect_due_orgs` against known eligible organizations. Forced row security can silently hide every organization when a restored function has the wrong owner. Each function needs a trusted owner independent of both service roles, with superuser or `BYPASSRLS` status, schema usage and read access to its source tables. Preserve the hardened search path from migration 0020. Never grant bypass to the app. Keep traffic stopped if discovery or permissions are unexpected.
5. A scheduler column failure requires checking the type and name of `crm_cadence_runs.scheduler_polled_at` and following the upgrade instructions below for earlier approval-only candidates. Verify actual app and backup logins, compare records to a trusted snapshot and test tenant isolation. Reconcile uncertain dispatch claims against external acknowledgements before resuming senders.

For an offline regression test with PostgreSQL 18 tools on PATH, run `bash scripts/test-restore-check.sh` as an unprivileged user. It creates its own disposable socket-only cluster and uses no configured database.

## Verify migration history before promotion

Require both `CRM_RESTORE_READY` from [the catalog check](#verify-a-logical-restore-before-opening-traffic) and a matching migration ledger. The catalog check can pass without a ledger. Run both checks after migration and role setup on the target, including after a restore. Keep traffic, workers and automatic deployments stopped until both pass.

From the approved release root, use a protected libpq service for the target administrator. Compare the ordered filenames and SHA-256 values byte for byte. Use the same query before an upgrade to check that the existing ledger matches a contiguous prefix of the release. Only pending files at the end may be absent before migration.

```bash
(
  set -eu
  export LC_ALL=C PGSERVICE=crm_recovery_admin
  expected=$(sha256sum sql/[0-9][0-9][0-9][0-9]_*.sql)
  recorded=$(psql -X -qAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT sha256 || '  sql/' || filename
FROM public.crm_schema_migrations
ORDER BY filename COLLATE "C";
SQL
  )
  diff -u <(printf '%s\n' "$expected") <(printf '%s\n' "$recorded")
  printf '%s\n' "$recorded" | sha256sum
)
```

For the combined release, apply migrations through `0043` from the combined checkout. Require exit code zero, no diff and the 43-file digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`. Stop on a missing ledger, an unexpected entry or any mismatch. Investigate the private `0026` candidate as described [below](#cadence-dispatch-upgrades-and-recovery). Never edit checksums to pass this check or run an older migration job against a newer ledger.

## Pre-flight check before migration 0030

Migration [`0030_booking_exclusion_and_quote_delivery.sql`](../sql/0030_booking_exclusion_and_quote_delivery.sql) adds the `crm_bookings_no_overlapping_confirmed_slots` GiST exclusion constraint on `public.crm_bookings` for `status = 'confirmed'`. Before upgrading an existing database, run this read-only check as an administrative `BYPASSRLS` role (or per tenant with `SET LOCAL app.org_id = :'org_id'` when row security is enforced) and verify it returns zero rows.

```sql
BEGIN READ ONLY;
SELECT a.org_id,
       a.host_owner_id,
       a.id AS booking_a_id,
       a.slot_start_at AS a_start,
       a.slot_end_at AS a_end,
       b.id AS booking_b_id,
       b.slot_start_at AS b_start,
       b.slot_end_at AS b_end
FROM public.crm_bookings a
JOIN public.crm_bookings b
  ON a.org_id = b.org_id
 AND a.host_owner_id = b.host_owner_id
 AND a.id < b.id
 AND a.status = 'confirmed'
 AND b.status = 'confirmed'
 AND tstzrange(a.slot_start_at, a.slot_end_at, '[)') && tstzrange(b.slot_start_at, b.slot_end_at, '[)')
ORDER BY a.org_id, a.host_owner_id, a.slot_start_at, a.id, b.id;
ROLLBACK;
```

If any pairs are returned, cancel or reschedule one booking in each overlapping pair before running migration `0030`.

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
contemporaneous records. Saving today's figures under an earlier date would
rewrite that date with current values.

## Reconcile saved sequences before cutover

Stop template edits, enrollment through every entry point, manual advancement and scheduled workers. Drain outstanding sends. Enable `CRM_DISABLE_AUTOMATED_OUTBOUND=1` on the API and worker. Keep these operations paused through reconciliation and the service upgrade.

Run this audit for each organization in a direct administrative `psql` session with `ON_ERROR_STOP` on. Set the `org_id` variable to that organization's ID. Saved slugs start with a letter. Older clients replaced each group of hyphens with an underscore, removed trailing underscores, then kept the first 62 characters. The query includes paused and archived templates because they can also own an alias.

```sql
BEGIN READ ONLY;
SET LOCAL app.org_id = :'org_id';
WITH templates AS (
  SELECT id, slug, status,
         left(rtrim(regexp_replace(slug, '-+', '_', 'g'), '_'), 62) AS legacy_slug
  FROM public.crm_sequence_templates WHERE org_id = :'org_id'
)
SELECT t.id AS template_id, t.slug, t.status, t.legacy_slug, other.slug AS other_owner,
       r.id AS run_id, r.person_id, r.cadence_slug, r.status AS run_status
FROM templates t
LEFT JOIN templates other ON other.id <> t.id
  AND t.legacy_slug ~ '^[a-z][a-z0-9_]{1,62}$'
  AND t.legacy_slug IN (other.slug, other.legacy_slug)
LEFT JOIN public.crm_cadence_runs r ON r.org_id = :'org_id'
  AND r.cadence_slug IN (t.slug, t.legacy_slug) AND r.status IN ('active', 'paused')
WHERE t.slug LIKE '%-%' OR other.id IS NOT NULL
   OR (t.slug <> t.legacy_slug AND r.id IS NOT NULL)
ORDER BY t.slug, other.slug, r.person_id, r.id;
ROLLBACK;
```

An open `intro` run blocks a second enrollment in `intro_` for the same person. An unambiguous alias needs no rewrite. If another template owns `intro` or normalizes to it, resolve the collision before enrollment. An ambiguous open run cannot establish ownership. Compare the original enrollment request, stored steps, audit history and transport receipts. Keep unresolved cases paused. Never infer ownership from a slug alone.

### Rename a template and reconcile its runs

A hyphenated slug such as `intro-test` fails preview and enrollment with `422 INVALID_CADENCE_SLUG`. Resolve hyphens and shared aliases one template at a time. Set `template_id` and `old_slug` from the audit. Pick a fresh `new_slug` that older clients would leave unchanged. The query rejects names owned by another template or alias and names used by any run. Do not replace hyphens across the table.

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL app.org_id = :'org_id';
UPDATE public.crm_sequence_templates t
SET slug = :'new_slug', updated_at = clock_timestamp()
WHERE t.org_id = :'org_id' AND t.id = :'template_id' AND t.slug = :'old_slug'
  AND :'new_slug' ~ '^[a-z][a-z0-9_]{0,60}[a-z0-9]$'
  AND NOT EXISTS (
    SELECT FROM public.crm_sequence_templates s
    WHERE s.org_id = t.org_id AND s.id <> t.id
      AND :'new_slug' IN (s.slug, left(rtrim(regexp_replace(s.slug, '-+', '_', 'g'), '_'), 62))
  )
  AND NOT EXISTS (
    SELECT FROM public.crm_cadence_runs r
    WHERE r.org_id = t.org_id AND r.cadence_slug = :'new_slug'
  )
RETURNING t.id, t.slug;
```

Require one returned template. In the same transaction, repeat this statement once per **confirmed** open run of that template. Set `run_id` and `person_id` from the audit. Leave runs owned by other templates untouched.

```sql
UPDATE public.crm_cadence_runs r
SET cadence_slug = :'new_slug', updated_at = clock_timestamp()
WHERE r.org_id = :'org_id' AND r.id = :'run_id' AND r.person_id = :'person_id'
  AND r.status IN ('active', 'paused')
  AND r.cadence_slug IN (:'old_slug', left(rtrim(regexp_replace(:'old_slug', '-+', '_', 'g'), '_'), 62))
  AND EXISTS (
    SELECT FROM public.crm_sequence_templates t
    WHERE t.org_id = r.org_id AND t.id = :'template_id' AND t.slug = :'new_slug'
  )
  AND NOT EXISTS (
    SELECT FROM public.crm_cadence_runs sibling
    WHERE sibling.org_id = r.org_id AND sibling.person_id = r.person_id
      AND sibling.cadence_slug = :'new_slug' AND sibling.status IN ('active', 'paused')
  )
RETURNING r.id, r.person_id, r.cadence_slug, r.status;
```

Require one returned row per confirmed run. Issue `ROLLBACK` on any discrepancy or uncertain ownership. Otherwise `COMMIT` after checking the full set. This preserves run IDs, dispatch claims and progress. Rerun the audit, update saved references and require fresh previews before resuming. Never re-enroll to repair a historical run.

## Cadence dispatch upgrades and recovery

### Solo-founder Delivery & Operations Health screen (`/governance`)

Day-to-day operational recovery does not require raw SQL. Sign in as a workspace administrator and open `/governance` (or `/governance?section=runtime&view=Agents%20at%20work`) to view **Delivery & Operations Health** (`GET /v1/ops/delivery-health`). The screen surfaces:

- **Unresolved sequence dispatches** (`awaiting_receipt`, `unknown_outcome`, and `acknowledged_unadvanced` claims) with age, contact, mailbox, and recommended action. For `awaiting_receipt` or `unknown_outcome` rows, verify your Sent folder and select **Confirm sent** (with an optional provider message ID or note; calls `POST /v1/ops/delivery-health/cadence-dispatches/:runId/:stepIndex/resolve` with `action: "confirm_sent"`) or select **Release & retry** (`action: "release_for_retry"`, unlocked after the 60-second in-flight cooldown so active sends cannot duplicate). For `acknowledged_unadvanced` rows (where the provider already acknowledged delivery with a `receipt_id`, but the run did not advance past `current_step`), select the 1-click **Advance step (no resend)** button (`action: "advance_acknowledged"`) to advance the sequence state cleanly without sending a duplicate email.
- **Buyer confirmation and calendar outbox** (`crm_buyer_effect_outbox`) items in `pending`, `retrying`, or `dead_letter` state for quote acceptances and confirmed bookings. `crm-api` runs an automatic background recovery loop over `crm_buyer_effect_due_orgs` with `lease_id` fencing to retry transient mail and calendar failures. Select **Retry now** (`POST /v1/ops/delivery-health/buyer-outbox/:effectKey/retry`) to re-queue and immediately drain a stalled or dead-lettered item.
- **Unhealthy or disconnected mailboxes** (including `503 MAILBOX_CREDENTIALS_UNAVAILABLE`, M365 `@odata.nextLink` continuation holds, multi-tick Gmail `nextPageToken` reconciliation, fail-closed worker sweeps with the 15-minute default `CRM_MAILBOX_MAX_SYNC_AGE_MS` freshness window, and revoked external calendars returning `503 CALENDAR_AVAILABILITY_UNAVAILABLE`) with direct links to `/governance?section=mailboxes` or `/inbox`.
- **Waiting agent approvals**, consent-suppressed contacts and stopped sequences, and the next scheduled outreach timestamp.

### Upgrade prerequisites and advanced SQL inspection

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
- **Acknowledged current step** (`acknowledged_unadvanced`) can indicate a failure writing mailbox history or advancing the run, or a pause or stop during handoff. Use the 1-click **Advance step (no resend)** button on `/governance` (`POST /v1/ops/delivery-health/cadence-dispatches/:runId/:stepIndex/resolve` with `action: "advance_acknowledged"`) to reconcile the run safely without resending, while preserving any newer stop or pause.
- **Uncertain outcome** stays blocked on both scheduled and manual paths until resolved. Use the **Delivery & Operations Health** screen on `/governance` (or `POST /v1/ops/delivery-health/cadence-dispatches/:runId/:stepIndex/resolve`) to run audited **Confirm sent**, **Release & retry**, or **Advance step (no resend)** recovery after verifying provider evidence. Never clear a claim manually in SQL or re-enroll to force a retry without authoritative proof of non-acceptance, confirming the old sender cannot resume, and rechecking eligibility and approvals.

Claims follow the run's lifetime. Back up claims together with runs and mailbox history. The key covers one step of one run. It cannot deduplicate separate enrollments or prevent a provider from duplicating an accepted message.

## Optional Connections event delivery

Run migration `0025_connections_outbox.sql` and the role setup before upgrading the API. The owner of `crm_connections_due_orgs` needs the same cross-organization discovery capability as `crm_discover_active_orgs`. Keep the API on the unprivileged application role. Verify recovery with the live PostgreSQL test in `apps/api/test/connections-outbox-live-pg.test.mjs`.

For a paired deployment set `ARCHWAY_CONNECTIONS_URL` and `ARCHWAY_CONNECTIONS_WEBHOOK_SECRET` in the API environment. Leave both unset for standalone use. Shadow mode skips the live queue and leaves existing retries paused. Drain before changing the URL. Pending rows are bound to the original URL digest and will resume only with the original URL configured.

With live delivery enabled, the API persists the event before the first HTTP attempt. Check which transaction wrote the outbox row before retrying.

- For staged record writes, [`mutateWithRecordEvent`](../apps/api/src/record-events.ts) passes the mutation's database client to [`stage`](../apps/api/src/events.ts). The record and outbox row commit together. An enqueue failure rolls back both and returns `503 CONNECTIONS_ENQUEUE_FAILED`. The caller can retry the rolled-back mutation. Local hooks and the first POST run only after commit.
- For writes without staging, the API can commit the record first and enqueue the event in a separate transaction. A crash or enqueue error can leave a saved record without a queued event. Check the record and outbox by organization and event ID. A missing row cannot retry automatically. Reconcile the event before taking action. Repeating the business write can duplicate its effects.

Once the row commits, let the outbox retry transport failures. An unconfirmed settlement can cause another POST even after the receiver accepted the first one. The receiver must deduplicate by `event_id`, also sent as `Idempotency-Key`. Network failures, HTTP 408, 429 and 5xx responses retry up to six total attempts. The API checks every five seconds. A crashed attempt becomes eligible after sixty seconds. Subscribers and playbooks do not run again on a transport retry.

Inspect status using an organization-scoped database session with `app.org_id` set. Alert on dead letters and overdue attempts. The API logs event IDs, attempt numbers and status without payloads. A successful POST clears the stored payload. Dead letters retain the payload for review. The live queue retires terminal rows older than seven days in batches. Retention pauses when live delivery is disabled.

```sql
SELECT event_id, status, attempts, http_status, next_attempt_at, updated_at
FROM public.crm_connections_outbox
WHERE status = 'dead_letter' OR next_attempt_at < now() - interval '1 minute'
ORDER BY updated_at LIMIT 100;
```
